import { expect, type Page, type Route } from "@playwright/test";
import { fulfillPhonicsFixture } from "./phonics-fixture";
import {
  fulfillReviewedImage,
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
} from "./real-data-fixture";
import { allowSyntheticSpeechUpload } from "./synthetic-speech-consent";

export const readingWords = ["Bé", "mèo", "đọc"].map((text, index) => ({
  word_id: `90000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  word_index: index,
  text,
  bbox: [0.1 + index * 0.28, 0.2, 0.25, 0.08],
  line_index: 0,
}));

const reviewPrompt = "Bé ____ đọc";
const reviewAnswer = "mèo";

// A one-pixel placeholder intentionally fails the reader's geometry check.
// Draw this fixture at the declared size and send the exact PNG through the
// authenticated, revision-bound image endpoint used by the reading screen.
async function readingPagePng(page: Page) {
  const png = await page.evaluate((words) => {
    const canvas = document.createElement("canvas");
    canvas.width = 600;
    canvas.height = 800;
    const ctx = canvas.getContext("2d")!;
    ctx.fillStyle = "#fff8df";
    ctx.fillRect(0, 0, 600, 800);
    ctx.fillStyle = "#d7e9be";
    ctx.beginPath();
    ctx.moveTo(0, 500);
    ctx.quadraticCurveTo(300, 300, 600, 500);
    ctx.lineTo(600, 800);
    ctx.lineTo(0, 800);
    ctx.fill();
    ctx.font = "40px sans-serif";
    ctx.fillStyle = "#172c40";
    for (const { text, bbox } of words)
      ctx.fillText(text, bbox[0] * canvas.width, bbox[1] * canvas.height + 48);
    return canvas.toDataURL("image/png").split(",")[1];
  }, readingWords);
  return Buffer.from(png, "base64");
}

const reviewChoices = [
  { id: "A", label: "chó", value: "chó" },
  { id: "B", label: reviewAnswer, value: reviewAnswer },
  { id: "C", label: "gà", value: "gà" },
];

export async function completeReadingReview(page: Page) {
  await expect(page.getByText(reviewPrompt, { exact: true })).toBeVisible({
    timeout: 25_000,
  });
  await page
    .getByRole("button", { name: "Tạm dừng nghe", exact: true })
    .click();
  await page
    .getByRole("button", { name: `B ${reviewAnswer}`, exact: true })
    .click();
  await expect(page.locator('[data-choice-state="correct"]')).toHaveText(/mèo/);
  await expect(page.getByText(reviewPrompt, { exact: true })).toBeHidden();
}

function wav(): Buffer {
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

export async function installReadingExperience(
  page: Page,
  options: {
    image?:
      | "valid"
      | "missing"
      | "broken"
      | "bad-boxes"
      | "untrusted-boxes"
      | "wrong-shape";
    /** Display-only stress case. No mock comparison is returned for this text. */
    displayText?: string;
    restored?: boolean;
    terminal?: "correct" | "unresolved";
    incorrectCount?: number;
    denyMicrophone?: boolean;
    silentMicrophone?: boolean;
    stt?: string;
    sttTexts?: string[];
    pauseBeforeToken?: number;
    sttUnavailable?: boolean;
    loseEventResponse?: boolean;
    /** Start on the preparation screen in tests that exercise the real handoff. */
    prepareFirst?: boolean;
    /** Keep the quiz fixture in sync when reading requests go to the disposable API. */
    persistedReading?: boolean;
  } = {},
) {
  const api = await installApiFixture(page);
  if (options.stt !== undefined || options.sttTexts || options.sttUnavailable) {
    await allowSyntheticSpeechUpload(page);
  }
  let finished = false;
  let reviewPrepared = false;
  let reviewAnswered = false;
  let reviewSolved = false;
  let initial = options.restored ?? false;
  const events: Record<string, unknown>[] = [];
  const receivedEvents: Record<string, unknown>[] = [];
  const comparisons: Record<string, unknown>[] = [];
  const unexpected: string[] = [];
  const base = `/reading/sessions/${ids.session}`;
  const reviewBase = `/tutor/sessions/${ids.session}/questions`;
  if (options.persistedReading) {
    page.on("response", (response) => {
      if (
        response.ok() &&
        response.request().method() === "POST" &&
        response.url() === "http://127.0.0.1:8000" + base + "/finish"
      ) {
        finished = true;
      }
    });
  }
  const reviewQuestionId = "82000000-0000-4000-8000-000000000001";
  const now = "2026-11-11T00:00:00Z";
  let initialAssessment = readingWords.map((word) => ({
    ...word,
    status: word.word_index === 1 ? "MISPRONUNCIATION" : "CORRECT",
  }));
  const failedBefore = options.incorrectCount ?? 0;
  let lostResponse = false;
  let sttCalls = 0;
  const headers = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers":
      "authorization,content-type,accept,x-voice-policy-mode,x-allow-google-stt-fallback,x-allow-google-tts-fallback,x-voice-region,x-voice-session-id,x-voice-page-id,x-voice-turn-id,x-voice-lock-update",
    "access-control-allow-methods": "GET,POST,PUT,DELETE,OPTIONS",
  };
  const respond = (route: Route, body: unknown, status = 200) =>
    route.fulfill({
      status,
      headers,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
  const session = () => ({
    id: ids.session,
    child_id: ids.child,
    book_id: ids.book,
    state: finished ? "FINISHED" : "PAGE_READY",
    started_at: now,
    ended_at: finished ? now : null,
    duration_ms: finished ? 60000 : null,
  });
  const progress = () => ({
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
    completed_pages: finished ? 1 : 0,
    pages: [
      {
        page_id: ids.page,
        page_revision_id: ids.revision,
        page_number: 1,
        page_order: 0,
        status: finished ? "COMPLETED" : "IN_PROGRESS",
        started_at: now,
        completed_at: finished ? now : null,
      },
    ],
  });
  const confirmed = () =>
    events.find(
      (event) => event.Status === "CONFIRMED" || event.status === "CONFIRMED",
    );
  const assisted = () => {
    const event = confirmed();
    const metadata = (event?.Metadata ?? event?.metadata) as
      Record<string, unknown> | undefined;
    return (
      metadata?.assisted === true || metadata?.resolution_status === "ASSISTED"
    );
  };
  const corrected = () =>
    options.terminal === "correct" || (Boolean(confirmed()) && !assisted());
  const failed = () =>
    failedBefore +
    events.filter(
      (event) => event.Status === "FAILED" || event.status === "FAILED",
    ).length;
  const summary = () => {
    const repeatedCat = comparisons.at(-1)?.transcript === "Bé mèo mèo đọc";
    return {
      assessment_version: 1,
      initial_assessment: initialAssessment,
      missing_words: [],
      extra_words: [],
      substitutions: repeatedCat
        ? []
        : [{ book_word: "mèo", spoken_word: "chó", book_index: 1 }],
      repeated_count: repeatedCat ? 1 : 0,
      repeated_words: repeatedCat ? ["mèo"] : [],
      repeated_book_indices: repeatedCat ? [1] : [],
      hesitations: [],
      hesitation_seconds: null,
    };
  };
  const report = () => ({
    report_id: ids.oldRevision,
    created_at: now,
    page_id: ids.page,
    page_revision_id: ids.revision,
    transcript: comparisons.at(-1)?.transcript ?? "Bé chó đọc",
    distance: 1,
    alignment: readingWords.map((word) => ({
      book_word: word.text,
      spoken_word: word.word_index === 1 ? "chó" : word.text,
      book_index: word.word_index,
      spoken_index: word.word_index,
      status: word.word_index === 1 ? "SUBSTITUTE" : "MATCH",
    })),
    summary: summary(),
  });
  const assessment = () =>
    initial
      ? {
          first_pass_correct: initialAssessment.filter(
            (w) => w.status === "CORRECT",
          ).length,
          first_pass_incorrect: initialAssessment.filter((w) =>
            ["MISPRONUNCIATION", "OMISSION"].includes(w.status),
          ).length,
          self_corrected_words: corrected() ? 1 : 0,
          unresolved_words: corrected()
            ? 0
            : initialAssessment.filter((w) =>
                ["MISPRONUNCIATION", "OMISSION"].includes(w.status),
              ).length,
          retry_attempts: failedBefore + events.length,
          skipped_after_retry_limit:
            !corrected() && (failed() >= 3 || options.terminal === "unresolved")
              ? 1
              : 0,
          recognition_uncertain: initialAssessment.filter(
            (w) => w.status === "UNCERTAIN",
          ).length,
        }
      : null;
  const imageUrl = `http://127.0.0.1:8000/books/catalog/${ids.book}/pages/${ids.page}/image?revision_id=${ids.revision}`;
  const original =
    options.image === "missing" ||
    options.image === "wrong-shape" ||
    options.image === "broken"
      ? undefined
      : await readingPagePng(page);
  let imageRequests = 0;
  await page.route(
    (url) => url.href === imageUrl,
    (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      imageRequests++;
      if (options.image === "missing")
        unexpected.push("GET missing page image");
      // A temporary outage leaves the reviewed text available. A 403 instead
      // withdraws the entire edition and is covered by a separate regression.
      if (options.image === "broken")
        return route.fulfill({ status: 503, headers });
      return fulfillReviewedImage(route, ids.revision, false, original);
    },
  );
  await page.route("http://127.0.0.1:8000/reading/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    const path = new URL(route.request().url()).pathname;
    const isReportPage =
      path === `/reading/history/${ids.session}/pages/${ids.page}`;
    if (
      (path.startsWith("/reading/history") && !isReportPage) ||
      path === "/reading/scan-page-ocr/jobs"
    )
      return route.fallback();
    if (path === base) return respond(route, session());
    if (
      isReportPage ||
      path === base + "/page" ||
      path === `/reading/pages/${ids.page}`
    )
      return respond(route, {
        page_id: ids.page,
        page_revision_id: ids.revision,
        page_number: 1,
        confidence: null,
        width: 600,
        height: 800,
        image_overlay_safe: options.image !== "untrusted-boxes",
        image_url:
          isReportPage || options.image === "missing" ? null : imageUrl,
        text: options.displayText ?? "Bé mèo đọc",
        words: options.displayText
          ? options.displayText.split(/\s+/).map((text, index) => ({
              word_id: `90000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
              word_index: index,
              text,
              bbox: [
                0.05 + (index % 6) * 0.15,
                0.1 + Math.floor(index / 6) * 0.09,
                0.13,
                0.065,
              ],
              line_index: Math.floor(index / 6),
            }))
          : options.image === "bad-boxes"
            ? readingWords.map((word) => ({ ...word, bbox: [-1, 0.2, 1, 1] }))
            : readingWords,
      });
    if (
      path === base + "/progress" ||
      path === base + `/pages/${ids.page}/complete`
    )
      return respond(route, progress());
    if (path === base + "/practice-state")
      return respond(route, {
        session_id: ids.session,
        legacy_evidence_present: false,
        pages: initial
          ? [
              {
                page_id: ids.page,
                page_revision_id: ids.revision,
                page_number: 1,
                transcript: "Bé chó đọc",
                initial_assessment: initialAssessment,
              },
            ]
          : [],
        words: initial
          ? [
              {
                page_id: ids.page,
                page_revision_id: ids.revision,
                word_id: readingWords[1].word_id,
                retry_attempt_count: failedBefore + events.length,
                incorrect_retry_count: failed(),
                resolution_status: assisted()
                  ? "ASSISTED"
                  : corrected()
                    ? "SELF_CORRECTED"
                    : options.terminal || failed() >= 3
                      ? "UNRESOLVED"
                      : "RETRYING",
              },
            ]
          : [],
      });
    if (path === base + "/completion-summary")
      return respond(route, {
        assessment: assessment(),
        duration_minutes: finished ? 1 : null,
        pages_explored: finished ? 1 : 0,
        selected_range_pages: 1,
        practiced_words: initial ? 3 : 0,
        score: initial ? 67 : null,
        correct_words: initial ? ["Bé", "đọc"] : [],
        mispronounced_words: initial ? ["mèo"] : [],
        assisted_words: assisted() ? ["mèo"] : [],
        skipped_words: [],
        transcripts: initial ? ["Bé chó đọc"] : [],
        spoken_words: initial ? ["Bé", "chó", "đọc"] : [],
      });
    if (path === base + "/finish") {
      finished = true;
      return respond(route, session());
    }
    if (path === base + "/reports")
      return respond(route, {
        session_id: ids.session,
        reports: initial ? [report()] : [],
        total: initial ? 1 : 0,
        assessment: assessment(),
      });
    if (path === "/reading/events") {
      const event = route.request().postDataJSON() as Record<string, unknown>;
      receivedEvents.push(event);
      if (
        !events.some((saved) => JSON.stringify(saved) === JSON.stringify(event))
      )
        events.push(event);
      if (options.loseEventResponse && !lostResponse) {
        lostResponse = true;
        return route.abort("failed");
      }
      return respond(
        route,
        { ...event, Id: ids.draftRevision, Confidence: null, CreatedAt: now },
        201,
      );
    }
    if (path === base + "/compare") {
      comparisons.push(
        route.request().postDataJSON() as Record<string, unknown>,
      );
      const submitted = comparisons.at(-1)?.initial_assessment as {
        word_id: string;
        status: string;
      }[];
      initialAssessment = readingWords.map((word) => ({
        ...word,
        ...submitted.find((item) => item.word_id === word.word_id),
        status:
          submitted.find((item) => item.word_id === word.word_id)?.status ??
          "UNCERTAIN",
      }));
      initial = true;
      return respond(route, { session_id: ids.session, ...report() });
    }
    if (path.includes("/questions"))
      return respond(route, { session_id: ids.session, questions: [] });
    unexpected.push(path);
    return respond(route, {}, 404);
  });
  await page.route("http://127.0.0.1:8000/voice/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers });
    const path = new URL(route.request().url()).pathname;
    if (path === "/voice/status")
      return respond(route, {
        default_mode: "local_only",
        default_voice_id: "fixture_vi",
        local: {
          available: !options.sttUnavailable,
          stt_ready: !options.sttUnavailable,
          tts_ready: true,
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
    if (
      path === "/voice/session-lock" &&
      ["POST", "PUT", "DELETE"].includes(route.request().method())
    ) {
      const body = (route.request().postDataJSON() ?? {}) as Record<
        string,
        unknown
      >;
      return respond(route, {
        session_id: body.session_id ?? ids.session,
        voice_id: body.voice_id ?? "fixture_vi",
        provider: body.provider ?? "local",
        locked: true,
      });
    }
    if (path === "/voice/voices")
      return respond(route, {
        default_voice_id: "fixture_vi",
        voices: [
          {
            voice_id: "fixture_vi",
            name: "Giọng mẫu tổng hợp",
            gender: "female",
          },
        ],
      });
    if (path === "/voice/text-to-speech/phonics")
      return fulfillPhonicsFixture(route, headers);
    if (path === "/voice/text-to-speech")
      return route.fulfill({ headers, contentType: "audio/wav", body: wav() });
    if (path === "/voice/speech-to-text") {
      sttCalls++;
      return options.sttUnavailable
        ? respond(
            route,
            { detail: { code: "STT_TEMPORARILY_UNAVAILABLE" } },
            503,
          )
        : respond(route, {
            text: options.sttTexts?.[sttCalls - 1] ?? options.stt ?? "mèo",
            language_code: "vi",
            language_probability: 0.99,
            words: options.sttTexts
              ? (options.sttTexts[sttCalls - 1] ?? "mèo")
                  .split(" ")
                  .map((text, index) => ({
                    text,
                    start:
                      index * 0.2 +
                      (index >= (options.pauseBeforeToken ?? Infinity)
                        ? 2.5
                        : 0),
                    end:
                      (index + 1) * 0.2 +
                      (index >= (options.pauseBeforeToken ?? Infinity)
                        ? 2.5
                        : 0),
                    type: "word",
                    logprob: -0.02,
                  }))
              : null,
          });
    }
    unexpected.push(path);
    return respond(route, {}, 404);
  });
  await page.route("http://127.0.0.1:8000/tutor/**", (route) => {
    const req = route.request();
    const method = req.method();
    const path = new URL(req.url()).pathname;
    if (method === "OPTIONS") return route.fulfill({ status: 204, headers });
    if (
      path.startsWith("/tutor/children/") &&
      path.endsWith("/progress-assessment")
    )
      return route.fallback();
    if (method === "POST" && path === reviewBase + "/generate" && finished) {
      const created = !reviewPrepared;
      reviewPrepared = true;
      return respond(route, {
        session_id: ids.session,
        total: 1,
        source: "RULE_BASED",
        created,
      });
    }
    if (
      method === "POST" &&
      (path === reviewBase + "/skip" ||
        path === `${reviewBase}/${reviewQuestionId}/skip`) &&
      reviewPrepared
    ) {
      reviewSolved = true;
      return route.fulfill({ status: 204, headers });
    }
    if (method === "GET" && path === reviewBase + "/next" && reviewPrepared) {
      return respond(route, {
        question: reviewSolved
          ? null
          : {
              id: reviewQuestionId,
              type: "CLOZE",
              prompt: reviewPrompt,
              page_revision_id: ids.revision,
              source_span: {
                start_word_index: 0,
                end_word_index_exclusive: readingWords.length,
                sentence_index: 0,
              },
              difficulty: 1,
              answered: reviewAnswered,
            },
        choices: reviewSolved ? [] : reviewChoices,
        progress_label: reviewSolved ? "Hoàn thành 1/1" : "Câu 1/1",
        position: 1,
        total: 1,
        completed: reviewSolved,
      });
    }
    if (
      method === "POST" &&
      path === `${reviewBase}/${reviewQuestionId}/answer` &&
      reviewPrepared
    ) {
      const { answer } = req.postDataJSON() as { answer: string };
      const isCorrect = answer === reviewAnswer;
      reviewAnswered = true;
      reviewSolved = true;
      return respond(route, {
        answer_id: "82000000-0000-4000-8000-000000000002",
        question_id: reviewQuestionId,
        submitted_answer: answer,
        is_correct: isCorrect,
        score: isCorrect ? 1 : 0,
        feedback_code: isCorrect ? "CORRECT" : "TRY_AGAIN",
        correct_answer: reviewAnswer,
      });
    }
    unexpected.push(`${method} ${path}`);
    return respond(route, {}, 404);
  });
  await page.addInitScript(
    ({ deny, silent }) => {
      const probe = {
        microphoneRequests: 0,
        activeTracks: 0,
        recordingStarts: 0,
        disconnect: () => {},
      };
      Object.assign(window, { __readingProbe: probe });
      Object.defineProperty(window, "SpeechRecognition", {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(window, "webkitSpeechRecognition", {
        configurable: true,
        value: undefined,
      });
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async () => {
          probe.microphoneRequests++;
          if (deny)
            throw new DOMException(
              "Isolated denied microphone fixture",
              "NotAllowedError",
            );
          const context = new AudioContext();
          await context.resume();
          const oscillator = context.createOscillator();
          const gain = context.createGain();
          const destination = context.createMediaStreamDestination();
          oscillator.frequency.value = 240;
          gain.gain.value = 0;
          oscillator.connect(gain);
          gain.connect(destination);
          oscillator.start();
          const stream = destination.stream;
          const schedule = () => {
            const start = context.currentTime;
            gain.gain.cancelScheduledValues(start);
            gain.gain.setValueAtTime(0, start);
            if (silent) return;
            for (let n = 0; n < 18; n++)
              gain.gain.setValueAtTime(
                n % 2 ? 0.035 : 0.12,
                start + 0.5 + n * 0.12,
              );
            gain.gain.setValueAtTime(0, start + 2.8);
          };
          Object.assign(stream, { __schedule: schedule });
          for (const track of stream.getTracks()) {
            probe.activeTracks++;
            const stop = track.stop.bind(track);
            let stopped = false;
            track.stop = () => {
              if (!stopped) {
                stopped = true;
                probe.activeTracks--;
                oscillator.stop();
                void context.close();
              }
              stop();
            };
          }
          probe.disconnect = () => {
            for (const track of stream.getTracks()) {
              track.stop();
              track.dispatchEvent(new Event("ended"));
            }
          };
          return stream;
        },
      });
      const NativeRecorder = window.MediaRecorder;
      class SyntheticRecorder extends NativeRecorder {
        start(timeslice?: number) {
          probe.recordingStarts++;
          (
            this.stream as MediaStream & { __schedule?: () => void }
          ).__schedule?.();
          super.start(timeslice);
        }
      }
      Object.defineProperty(window, "MediaRecorder", {
        configurable: true,
        value: SyntheticRecorder,
      });
    },
    {
      deny: options.denyMicrophone ?? false,
      silent: options.silentMicrophone ?? false,
    },
  );
  if (options.prepareFirst) {
    api.previewStatus = 200;
    await page.addInitScript(({ parent, child }) => {
      sessionStorage.setItem(`viread:selected-child:${parent}`, child);
    }, ids);
    await page.goto(
      `/reading-preparation?bookId=${ids.book}&pageId=${ids.page}&endPageId=${ids.page}`,
    );
  } else {
    await page.goto(`/reading/${ids.session}?state=reading`);
    await expect(
      page.getByRole("button", { name: "Nghe đọc mẫu cả trang" }),
    ).toBeVisible();
  }
  return {
    api,
    events,
    receivedEvents,
    comparisons,
    assessment,
    unexpected,
    imageRequests: () => imageRequests,
    sttCalls: () => sttCalls,
  };
}
