import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page, type Route } from "@playwright/test";
import { compareReadingPage } from "./reading-comparison-fixture";
import {
  ids,
  installApiFixture,
  PLAYWRIGHT_ORIGIN,
  readyVoiceStatus,
} from "./real-data-fixture";
import { allowSyntheticSpeechUpload } from "./synthetic-speech-consent";

const EVIDENCE_DIR = resolve(process.cwd(), "../docs/reading/evidence");

const PAGE_1_ID = ids.page;
const PAGE_1_REV = ids.revision;
const PAGE_2_ID = "55555555-5555-4555-8555-555555555556";
const PAGE_2_REV = "66666666-6666-4666-8666-666666666667";

const pageOneWords = ["Bé", "mèo", "nhỏ", "đang"].map((text, index) => ({
  word_id: `91000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  word_index: index,
  text,
  bbox: [0.08 + index * 0.21, 0.22, 0.18, 0.08] as const,
  line_index: 0,
}));

const pageTwoWords = ["An", "vui", "vẻ", "đọc"].map((text, index) => ({
  word_id: `92000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
  word_index: index,
  text,
  bbox: [0.08 + index * 0.21, 0.22, 0.18, 0.08] as const,
  line_index: 0,
}));

function wav(): Buffer {
  const audio = Buffer.alloc(44 + 3200);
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
  audio.writeUInt32LE(3200, 40);
  return audio;
}

interface AutopilotHarness {
  completeCalls: string[];
  finishCalls: () => number;
  generationCalls: () => number;
  comparedPageIds: string[];
  retryEvents: Array<Record<string, unknown>>;
  presenceSettingsUpdates: boolean[];
  ttsRequests: string[];
  sttRequests: () => number;
  sttResponseStatuses: number[];
  quizSubmissions: Array<{ questionId: string; answer: string }>;
  currentPageIndex: () => number;
}

async function installAutopilotSession(
  page: Page,
  options: {
    failFirstComplete?: boolean;
    initialState?: "ready" | "reading" | "question";
    customFirstPageWords?: readonly string[];
    customFirstPageEntries?: ReadonlyArray<{
      text: string;
      line_index: number;
      bbox?: readonly [number, number, number, number];
    }>;
    voiceGender?: "female" | "male";
    enableQuiz?: boolean;
    questionDelayMs?: number;
    disableMediaRecorder?: boolean;
    disableAutoMicPulse?: boolean;
    ttsDelayMs?: number;
    pageWriteDelayMs?: number;
    omitRecognitionEndOnStop?: boolean;
    failAnswerCount?: number;
    holdSuccessfulAnswer?: Promise<void>;
    sttResults?: Array<{ status: number; text?: string }>;
  } = {},
): Promise<AutopilotHarness> {
  await installApiFixture(page);

  const now = "2026-11-21T12:00:00Z";
  const base = `/reading/sessions/${ids.session}`;
  let currentIndex = 0;
  const completedPages = [false, false];
  let failCompleteRemaining = options.failFirstComplete ? 1 : 0;
  let failAnswerRemaining = options.failAnswerCount ?? 0;
  let presenceEnabled = false;
  const completeCalls: string[] = [];
  let finishCalls = 0;
  let generationCalls = 0;
  const comparedPageIds: string[] = [];
  const retryEvents: Array<Record<string, unknown>> = [];
  const presenceSettingsUpdates: boolean[] = [];
  const ttsRequests: string[] = [];
  const quizSubmissions: Array<{ questionId: string; answer: string }> = [];
  const sttQueue = [...(options.sttResults ?? [])];
  let sttRequests = 0;
  const sttResponseStatuses: number[] = [];
  let quizIndex = 0;
  const quizQuestions = [
    {
      id: "81000000-0000-4000-8000-000000000001",
      prompt: "Bạn nào thích ăn cá?",
      correct: "Con mèo",
      story_hint: "Trong truyện, bạn mèo nhỏ rất thích ăn cá rán.",
      choices: [
        { id: "A", label: "Con mèo", value: "Con mèo" },
        { id: "B", label: "Con vịt", value: "Con vịt" },
        { id: "C", label: "Con gà", value: "Con gà" },
      ],
    },
    {
      id: "81000000-0000-4000-8000-000000000002",
      prompt: "Bé đi đâu buổi sáng?",
      correct: "Đi học",
      story_hint: "Buổi sáng bé đeo cặp đi học cùng bạn.",
      choices: [
        { id: "A", label: "Đi ngủ", value: "Đi ngủ" },
        { id: "B", label: "Đi học", value: "Đi học" },
        { id: "C", label: "Đi bơi", value: "Đi bơi" },
      ],
    },
    {
      id: "81000000-0000-4000-8000-000000000003",
      prompt: "Ai nấu cơm cho bé?",
      correct: "Mẹ của bé",
      story_hint: "Buổi trưa mẹ của bé nấu bữa cơm thơm ngon.",
      choices: [
        { id: "A", label: "Bác gấu", value: "Bác gấu" },
        { id: "B", label: "Chú thỏ", value: "Chú thỏ" },
        { id: "C", label: "Mẹ của bé", value: "Mẹ của bé" },
      ],
    },
  ];

  const corsHeaders = {
    "access-control-allow-origin": PLAYWRIGHT_ORIGIN,
    "access-control-allow-headers": "authorization,content-type,accept",
    "access-control-allow-methods": "GET,POST,PUT,OPTIONS",
  };
  const json = (route: Route, body: unknown, status = 200) =>
    route.fulfill({
      status,
      headers: corsHeaders,
      contentType: "application/json",
      body: JSON.stringify(body),
    });

  const activeFirstPageWords = options.customFirstPageEntries
    ? options.customFirstPageEntries.map((entry, index) => ({
        word_id: `91000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
        word_index: index,
        text: entry.text,
        bbox:
          entry.bbox ??
          ([
            0.08 + (index % 5) * 0.16,
            0.14 + entry.line_index * 0.11,
            0.14,
            0.06,
          ] as const),
        line_index: entry.line_index,
      }))
    : options.customFirstPageWords
      ? options.customFirstPageWords.map((text, index) => ({
          word_id: `91000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
          word_index: index,
          text,
          bbox: [0.08 + index * 0.21, 0.22, 0.18, 0.08] as const,
          line_index: 0,
        }))
      : pageOneWords;

  const pages = [
    {
      page_id: PAGE_1_ID,
      page_revision_id: PAGE_1_REV,
      page_number: 1,
      confidence: 0.96,
      width: 600,
      height: 800,
      image_overlay_safe: false,
      image_url: null,
      text: activeFirstPageWords.map((w) => w.text).join(" "),
      words: activeFirstPageWords,
    },
    {
      page_id: PAGE_2_ID,
      page_revision_id: PAGE_2_REV,
      page_number: 2,
      confidence: 0.96,
      width: 600,
      height: 800,
      image_overlay_safe: false,
      image_url: null,
      text: "An vui vẻ đọc",
      words: pageTwoWords,
    },
  ];

  const progress = () => ({
    session_id: ids.session,
    persisted: true,
    start_page_id: PAGE_1_ID,
    end_page_id: PAGE_2_ID,
    current_page_id: pages[currentIndex].page_id,
    start_page_number: 1,
    end_page_number: 2,
    current_page_number: pages[currentIndex].page_number,
    current_index: currentIndex,
    total_pages: 2,
    completed_pages: completedPages.filter(Boolean).length,
    pages: pages.map((p, index) => ({
      page_id: p.page_id,
      page_revision_id: p.page_revision_id,
      page_number: p.page_number,
      page_order: index,
      status: completedPages[index]
        ? "COMPLETED"
        : index === currentIndex
          ? "IN_PROGRESS"
          : "PENDING",
      started_at: index <= currentIndex ? now : null,
      completed_at: completedPages[index] ? now : null,
    })),
  });

  await page.route("http://127.0.0.1:8000/books/*/pages", (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    return json(
      route,
      pages.map((p) => ({
        page_id: p.page_id,
        page_number: p.page_number,
        lifecycle_status: "ACTIVE",
        current_verified_revision_id: p.page_revision_id,
        preview_url: null,
      })),
    );
  });

  await page.route("http://127.0.0.1:8000/reading-presence/**", (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    const path = new URL(route.request().url()).pathname;
    if (path === "/reading-presence/settings") {
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON() as {
          email_enabled?: boolean;
        };
        presenceEnabled = Boolean(body?.email_enabled);
        presenceSettingsUpdates.push(presenceEnabled);
      }
      return json(route, { email_enabled: presenceEnabled, updated_at: now });
    }
    if (path.endsWith("/cancel")) {
      return json(route, { cancelled: 0 });
    }
    return json(route, { ok: true });
  });

  await page.route("http://127.0.0.1:8000/reading/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    const url = new URL(route.request().url());
    const path = url.pathname;
    if (path.startsWith("/reading/history")) return route.fallback();
    if (path === base) {
      return json(route, {
        id: ids.session,
        child_id: ids.child,
        book_id: ids.book,
        state: "PAGE_READY",
        started_at: now,
        ended_at: null,
        duration_ms: null,
      });
    }
    if (path === base + "/page") {
      return json(route, pages[currentIndex]);
    }
    const requestedPage = pages.find(
      (p) => path === `/reading/pages/${p.page_id}`,
    );
    if (
      requestedPage &&
      url.searchParams.get("revision_id") === requestedPage.page_revision_id
    ) {
      return json(route, requestedPage);
    }
    if (path === base + "/progress") {
      return json(route, progress());
    }
    if (path.startsWith(base + "/pages/") && path.endsWith("/complete")) {
      const pageId = path.split("/")[5] ?? "";
      completeCalls.push(pageId);
      if (failCompleteRemaining > 0) {
        failCompleteRemaining -= 1;
        // Signal the simulated outage before the 503 so the automatic save
        // retry cannot win the race with the manual retry or reconnection.
        await page.evaluate(() => window.dispatchEvent(new Event("offline")));
        return json(route, { detail: "Temporary network outage" }, 503);
      }
      const idx = pages.findIndex((p) => p.page_id === pageId);
      if (idx >= 0) completedPages[idx] = true;
      if (options.pageWriteDelayMs)
        await new Promise((resolve) =>
          setTimeout(resolve, options.pageWriteDelayMs),
        );
      return json(route, progress());
    }
    if (path === base + "/navigate") {
      const body = route.request().postDataJSON() as {
        target_page_id?: string;
      };
      const idx = pages.findIndex((p) => p.page_id === body?.target_page_id);
      if (idx >= 0) currentIndex = idx;
      if (options.pageWriteDelayMs)
        await new Promise((resolve) =>
          setTimeout(resolve, options.pageWriteDelayMs),
        );
      return json(route, progress());
    }
    if (path === base + "/practice-state") {
      return json(route, {
        session_id: ids.session,
        legacy_evidence_present: false,
        pages: [],
        words: [],
      });
    }
    if (path === base + "/completion-summary") {
      return json(route, {
        assessment: null,
        duration_minutes: 1,
        pages_explored: completedPages.filter(Boolean).length,
        selected_range_pages: 2,
        practiced_words: 8,
        score: 100,
        correct_words: ["Bé", "mèo", "nhỏ", "đang"],
        mispronounced_words: [],
        skipped_words: [],
        transcripts: ["Bé mèo nhỏ đang"],
        spoken_words: ["Bé", "mèo", "nhỏ", "đang"],
      });
    }
    if (path === base + "/compare") {
      const result = compareReadingPage(route.request(), pages);
      if (!result)
        return json(route, { detail: "Page revision not found" }, 404);
      comparedPageIds.push(result.page_id);
      return json(route, result);
    }
    if (path === "/reading/events") {
      const body = route.request().postDataJSON() as Record<string, unknown>;
      retryEvents.push(body);
      return json(route, {
        Id: "99999999-0000-4000-8000-000000000001",
        SessionId: body.SessionId ?? ids.session,
        PageId: body.PageId ?? pages[currentIndex].page_id,
        PageRevisionId:
          body.PageRevisionId ?? pages[currentIndex].page_revision_id,
        WordId: body.WordId ?? null,
        Type: body.Type ?? "WORD_RETRY",
        StartMs: body.StartMs ?? 0,
        EndMs: body.EndMs ?? null,
        Confidence: null,
        Status: body.Status ?? "CONFIRMED",
        Metadata: body.Metadata ?? {},
        CreatedAt: now,
      });
    }
    if (path === base + "/finish") {
      finishCalls += 1;
      return json(route, {
        id: ids.session,
        child_id: ids.child,
        book_id: ids.book,
        state: "FINISHED",
        started_at: now,
        ended_at: now,
        duration_ms: 45_000,
      });
    }
    if (path.includes("/questions")) {
      return json(route, { session_id: ids.session, questions: [] });
    }
    return json(route, {}, 404);
  });

  await page.route("http://127.0.0.1:8000/voice/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    const path = new URL(route.request().url()).pathname;
    const isMale = options.voiceGender === "male";
    const voiceId = isMale ? "local_north_thien_minh" : "fixture_vi";
    if (path === "/voice/status" && route.request().method() === "GET")
      return json(route, readyVoiceStatus(voiceId));
    if (path === "/voice/voices") {
      return json(route, {
        default_voice_id: voiceId,
        voices: [
          {
            voice_id: voiceId,
            name: isMale
              ? "Thầy Thiên Minh (Miền Bắc)"
              : "Giọng mẫu tiếng Việt",
            gender: isMale ? "male" : "female",
          },
        ],
      });
    }
    if (path === "/voice/text-to-speech") {
      try {
        const body = route.request().postDataJSON() as { text?: string } | null;
        if (body?.text) ttsRequests.push(body.text);
      } catch {
        // ignore non-JSON body
      }
      if (options.ttsDelayMs) {
        await new Promise((r) => setTimeout(r, options.ttsDelayMs));
      }
      return route.fulfill({
        headers: corsHeaders,
        contentType: "audio/wav",
        body: wav(),
      });
    }
    if (path === "/voice/speech-to-text") {
      sttRequests++;
      const nextStt = sttQueue.shift();
      sttResponseStatuses.push(nextStt?.status ?? 503);
      if (nextStt && nextStt.status === 200) {
        return json(route, {
          text: nextStt.text ?? "",
          language_code: "vi",
          language_probability: 1,
          words: null,
          provider: "local",
          fallback_used: false,
        });
      }
      return json(
        route,
        { detail: { code: "STT_TEMPORARILY_UNAVAILABLE" } },
        nextStt?.status ?? 503,
      );
    }
    return json(route, {}, 404);
  });

  await page.route("http://127.0.0.1:8000/tutor/**", async (route) => {
    if (route.request().method() === "OPTIONS")
      return route.fulfill({ status: 204, headers: corsHeaders });
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith("/questions/generate")) {
      generationCalls += 1;
      if (options.questionDelayMs) {
        await new Promise((resolve) =>
          setTimeout(resolve, options.questionDelayMs),
        );
      }
      const shouldQuiz =
        options.enableQuiz || options.initialState === "question";
      return json(route, {
        session_id: ids.session,
        total: shouldQuiz ? quizQuestions.length : 0,
        source: "AI",
        created: shouldQuiz,
      });
    }
    if (path.endsWith(`/questions/${quizQuestions[quizIndex]?.id}/skip`)) {
      quizIndex += 1;
      return route.fulfill({ status: 204, headers: corsHeaders });
    }
    if (path.endsWith("/questions/next")) {
      const q = quizQuestions[quizIndex];
      if (!q) {
        return json(route, {
          question: null,
          choices: [],
          progress_label: "Hoàn thành",
          position: quizQuestions.length,
          total: quizQuestions.length,
          completed: true,
        });
      }
      return json(route, {
        question: {
          id: q.id,
          type: "FACTUAL",
          prompt: q.prompt,
          page_revision_id: PAGE_1_REV,
          source_span: {
            start_word_index: 0,
            end_word_index_exclusive: 3,
            sentence_index: 0,
          },
          difficulty: 1,
          answered: false,
        },
        choices: q.choices,
        progress_label: `Câu ${quizIndex + 1}/${quizQuestions.length}`,
        position: quizIndex + 1,
        total: quizQuestions.length,
        completed: false,
      });
    }
    if (path.includes("/questions/") && path.endsWith("/answer")) {
      if (failAnswerRemaining > 0) {
        failAnswerRemaining -= 1;
        return json(route, { detail: "Temporary 500" }, 500);
      }
      const body = route.request().postDataJSON() as { answer?: string };
      const answer = body?.answer ?? "";
      const q = quizQuestions[quizIndex] ?? quizQuestions[0];
      const isCorrect = answer === q.correct;
      quizSubmissions.push({ questionId: q.id, answer });
      quizIndex += 1;
      await options.holdSuccessfulAnswer;
      return json(route, {
        answer_id: "82000000-0000-4000-8000-000000000001",
        question_id: q.id,
        submitted_answer: answer,
        is_correct: isCorrect,
        score: isCorrect ? 1 : 0,
        feedback_code: isCorrect ? "CORRECT" : "TRY_AGAIN",
        correct_answer: q.correct,
        story_hint: isCorrect ? null : q.story_hint,
      });
    }
    return route.fallback();
  });

  if (options.disableMediaRecorder) {
    await page.addInitScript(() => {
      Object.defineProperty(window, "MediaRecorder", {
        configurable: true,
        value: undefined,
      });
    });
  }

  if (options.voiceGender === "male") {
    await page.addInitScript(() => {
      window.localStorage.setItem(
        "viread.speech-preferences.v1",
        JSON.stringify({ voiceId: "local_north_thien_minh", speed: 0.9 }),
      );
    });
  }

  await page.addInitScript(
    ({ disableAutoMicPulse, omitRecognitionEndOnStop }) => {
      type RecInstance = {
        onresult: ((event: unknown) => void) | null;
        onend: (() => void) | null;
        onerror: ((event: unknown) => void) | null;
        results: Array<{
          isFinal: boolean;
          length: number;
          0: { transcript: string; confidence: number };
        }>;
        say: (transcript: string, confidence?: number) => void;
        sayInterim: (transcript: string) => void;
      };
      const instances: RecInstance[] = [];
      const spoken: string[] = [];
      let recognitionStarts = 0;
      let microphoneRequests = 0;
      let mediaPlays = 0;
      // new Audio() can play outside the DOM, including a cached reminder.
      const play = HTMLMediaElement.prototype.play;
      HTMLMediaElement.prototype.play = function () {
        mediaPlays += 1;
        return play.call(this);
      };

      class FakeSpeechRecognition {
        continuous = true;
        interimResults = true;
        lang = "vi-VN";
        maxAlternatives = 1;
        onresult: ((event: unknown) => void) | null = null;
        onend: (() => void) | null = null;
        onerror: ((event: unknown) => void) | null = null;
        results: Array<{
          isFinal: boolean;
          length: number;
          0: { transcript: string; confidence: number };
        }> = [];
        constructor() {
          instances.push(this);
        }
        start() {
          recognitionStarts += 1;
        }
        abort() {
          this.onend?.();
        }
        stop() {
          if (!omitRecognitionEndOnStop) this.onend?.();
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
        sayInterim(transcript: string) {
          this.onresult?.({
            resultIndex: this.results.length,
            results: [
              ...this.results,
              {
                isFinal: false,
                length: 1,
                0: { transcript, confidence: 0 },
              },
            ],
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

      let activeGainNode: GainNode | null = null;
      let activeOscillator: OscillatorNode | null = null;
      let speechPulseTimer: ReturnType<typeof setTimeout> | null = null;
      Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
        configurable: true,
        value: async (constraints?: MediaStreamConstraints) => {
          if (constraints?.video) {
            const canvas = document.createElement("canvas");
            canvas.width = 64;
            canvas.height = 48;
            return canvas.captureStream(1);
          }
          microphoneRequests += 1;
          const ctx = new AudioContext();
          await ctx.resume();
          const osc = ctx.createOscillator();
          const gain = ctx.createGain();
          activeGainNode = gain;
          activeOscillator = osc;
          const dest = ctx.createMediaStreamDestination();
          osc.frequency.value = 240;
          // Realistic room floor (0.0005) during initial calibration, pulsing to
          // voice level (0.12) so AudioQualityMonitor detects speech cleanly
          // instead of treating a constant tone as fan noise.
          gain.gain.value = 0.0005;
          if (!disableAutoMicPulse) {
            setTimeout(() => {
              if (activeGainNode === gain) {
                gain.gain.value = 0.12;
                setTimeout(() => {
                  if (activeGainNode === gain) gain.gain.value = 0.0005;
                }, 260);
              }
            }, 210);
          }
          osc.connect(gain);
          gain.connect(dest);
          osc.start();
          const stream = dest.stream;
          for (const track of stream.getTracks()) {
            const stop = track.stop.bind(track);
            track.stop = () => {
              try {
                osc.stop();
                void ctx.close();
              } catch {
                // ignore
              }
              stop();
            };
          }
          return stream;
        },
      });

      Object.assign(window, {
        __autopilotSpeech: {
          count: () => instances.length,
          activity: () => ({
            instances: instances.length,
            recognitionStarts,
            microphoneRequests,
            spoken: spoken.length,
            mediaPlays,
          }),
          say: (transcript: string, confidence = 0.95) => {
            const active = instances[instances.length - 1];
            if (!active)
              throw new Error("No active SpeechRecognition instance");
            if (activeGainNode) {
              activeGainNode.gain.value = 0.12;
              if (speechPulseTimer) clearTimeout(speechPulseTimer);
              speechPulseTimer = setTimeout(() => {
                if (activeGainNode) activeGainNode.gain.value = 0.0005;
              }, 220);
            }
            active.say(transcript, confidence);
          },
          sayInterim: (transcript: string) => {
            const active = instances[instances.length - 1];
            if (!active)
              throw new Error("No active SpeechRecognition instance");
            active.sayInterim(transcript);
          },
          emitError: (error: string) => {
            const active = instances[instances.length - 1];
            if (!active)
              throw new Error("No active SpeechRecognition instance");
            active.onerror?.({ error });
            active.onend?.();
          },
          setQuiet: (quiet: boolean) => {
            if (speechPulseTimer) {
              clearTimeout(speechPulseTimer);
              speechPulseTimer = null;
            }
            if (activeGainNode) {
              activeGainNode.gain.value = quiet ? 0.0005 : 0.12;
            }
          },
          pulseVad: () => {
            const gain = activeGainNode;
            const osc = activeOscillator;
            if (gain && osc) {
              // The explicit retry pulse models voiced speech, not a pure
              // 240 Hz beep that the short-word noise gate correctly rejects.
              osc.setPeriodicWave(
                osc.context.createPeriodicWave(
                  new Float32Array(3),
                  new Float32Array([0, 1, 0.3]),
                ),
              );
              gain.gain.value = 0.12;
              if (speechPulseTimer) clearTimeout(speechPulseTimer);
              speechPulseTimer = setTimeout(() => {
                if (activeGainNode === gain) gain.gain.value = 0.0005;
              }, 280);
            }
          },
          spoken: () => [...spoken],
        },
      });
    },
    {
      disableAutoMicPulse: Boolean(options.disableAutoMicPulse),
      omitRecognitionEndOnStop: Boolean(options.omitRecognitionEndOnStop),
    },
  );

  const stateParam = options.initialState ?? "ready";
  await page.goto(`/reading/${ids.session}?state=${stateParam}`);

  return {
    completeCalls,
    finishCalls: () => finishCalls,
    generationCalls: () => generationCalls,
    comparedPageIds,
    retryEvents,
    presenceSettingsUpdates,
    ttsRequests,
    sttRequests: () => sttRequests,
    sttResponseStatuses,
    quizSubmissions,
    currentPageIndex: () => currentIndex,
  };
}

async function assertNoHorizontalOverflow(page: Page) {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(2);
}

function speechFixture(page: Page) {
  const activity = () =>
    page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: {
            activity(): {
              recognitionStarts: number;
              microphoneRequests: number;
              spoken: number;
              mediaPlays: number;
            };
          };
        }
      ).__autopilotSpeech.activity(),
    );
  const say = (value: string) =>
    page.evaluate(
      (text) =>
        (
          window as unknown as {
            __autopilotSpeech: { say(t: string): void };
          }
        ).__autopilotSpeech.say(text),
      value,
    );
  return { activity, say };
}

test.describe("ViRead automatic reading flow (E2E)", () => {
  for (const scenario of ["choose", "continued"] as const) {
    test(`similar line starts wait for the child (${scenario})`, async ({
      page,
    }, testInfo) => {
      const lines = [
        "Sáng nay trời trong và mát.",
        "Bé Lan đi chợ.",
        "Ngoài sân có nắng vàng.",
        "Bé Lan đi học.",
      ];
      const harness = await installAutopilotSession(page, {
        initialState: "reading",
        disableMediaRecorder: true,
        disableAutoMicPulse: true,
        customFirstPageEntries: lines.flatMap((line, line_index) =>
          line.split(" ").map((text, i) => ({
            text,
            line_index,
            bbox: [
              0.03 + i * 0.16,
              0.1 + line_index * 0.16,
              0.14,
              0.06,
            ] as const,
          })),
        ),
      });
      await page
        .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
        .click();
      const activity = () =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: {
                activity(): {
                  recognitionStarts: number;
                  microphoneRequests: number;
                  spoken: number;
                  mediaPlays: number;
                };
              };
            }
          ).__autopilotSpeech.activity(),
        );
      const say = (value: string) =>
        page.evaluate(
          (text) =>
            (
              window as unknown as {
                __autopilotSpeech: { say(t: string): void };
              }
            ).__autopilotSpeech.say(text),
          value,
        );
      await expect
        .poll(async () => (await activity()).recognitionStarts)
        .toBe(1);
      const before = await activity();
      const prompt = page.getByTestId("reading-line-choice");
      const word = (i: number) =>
        page
          .locator(
            `[data-word-id="91000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}"]`,
          )
          .first();
      await say("Bé Lan đi");
      if (scenario === "continued") {
        await say("học");
        await expect.poll(() => harness.currentPageIndex()).toBe(1);
        await expect(prompt).toHaveCount(0);
        expect(harness.completeCalls).toHaveLength(1);
      } else {
        const options = prompt.getByRole("button");
        await expect(prompt).toBeVisible();
        await expect(options).toHaveCount(2);
        await expect(options.nth(0)).toContainText("Bé Lan đi chợ.");
        await expect(options.nth(1)).toContainText("Bé Lan đi học.");
        await expect(options.nth(1)).toContainText("vàng.");
        await expect(word(6)).not.toHaveAttribute(
          "data-reading-state",
          "correct",
        );
        await expect(word(15)).not.toHaveAttribute(
          "data-reading-state",
          "correct",
        );
        await assertNoHorizontalOverflow(page);
        await page.screenshot({ path: testInfo.outputPath("line-choice.png") });
        if (testInfo.project.name === "mobile") {
          // Both choices must be reachable without scrolling the feedback
          // tray, even when the small phone keeps the microphone controls.
          await page.setViewportSize({ width: 320, height: 568 });
          await assertNoHorizontalOverflow(page);
          await expect(
            page.getByRole("button", {
              name: "Dừng nhận diện giọng nói",
              exact: true,
            }),
          ).toBeInViewport({ ratio: 0.95 });
        }
        for (const button of await options.all()) {
          await expect(button).toBeInViewport({ ratio: 0.95 });
          expect((await button.boundingBox())?.height).toBeGreaterThanOrEqual(
            44,
          );
        }
        expect(await activity()).toEqual(before);
        await options.nth(1).click();
        await expect(prompt).toHaveCount(0);
        for (const index of [15, 16, 17])
          await expect(word(index)).toHaveAttribute(
            "data-reading-state",
            "correct",
          );
        for (const index of [6, 7, 8, 9, 18])
          await expect(word(index)).not.toHaveAttribute(
            "data-reading-state",
            /correct|incorrect|skipped/,
          );
        expect(harness.completeCalls).toHaveLength(0);
        expect(await activity()).toEqual(before);
        await say("học");
        await expect.poll(() => harness.currentPageIndex()).toBe(1);
        expect(harness.completeCalls).toHaveLength(1);
      }
      expect(harness.retryEvents).toEqual([]);
    });
  }

  test("device-only retry offers reading by hand when recording is unsupported", async ({
    page,
  }) => {
    const harness = await installAutopilotSession(page, {
      disableMediaRecorder: true,
      enableQuiz: true,
    });
    const { activity, say } = speechFixture(page);
    await page.getByRole("button", { name: "Bắt đầu đọc" }).click();
    await expect
      .poll(async () => (await activity()).recognitionStarts)
      .toBeGreaterThanOrEqual(1);
    await say("Bé nhỏ đang");
    await expect(page.getByLabel("Trang sách 2")).toBeVisible();
    await expect
      .poll(async () => (await activity()).recognitionStarts)
      .toBeGreaterThanOrEqual(2);
    const pageTwo = await activity();
    await say("An vui vẻ đọc");
    const retry = page.getByRole("button", { name: "Đồng ý, đọc lại" });
    await expect(retry).toBeVisible();
    // The yes/no invitation has its own listener. Observe a complete prompt,
    // then measure only the word retry following the child's choice.
    await expect
      .poll(async () => (await activity()).recognitionStarts)
      .toBeGreaterThan(pageTwo.recognitionStarts);
    const before = await activity();
    await retry.click();

    const prompt = page.getByText("Máy chưa nghe được. Con tự đọc từ này nhé.");
    await expect(prompt).toBeInViewport({ ratio: 1 });
    await expect(page.getByLabel("Trang sách 1")).toBeVisible();
    await expect(page.getByRole("button", { name: /bật mic/i })).toHaveCount(0);
    expect(await activity()).toEqual(before);
    const next = page.getByRole("button", { name: "Đọc tiếp", exact: true });
    await expect(next).toBeInViewport({ ratio: 1 });
    await assertNoHorizontalOverflow(page);
    await page.getByRole("button", { name: "Nghe mẫu từ cần đọc lại" }).click();
    await expect
      .poll(async () => {
        const { mediaPlays, spoken } = await activity();
        return mediaPlays + spoken;
      })
      .toBe(before.mediaPlays + before.spoken + 1);
    await expect(prompt).toBeVisible();
    expect(await activity()).toMatchObject({
      microphoneRequests: before.microphoneRequests,
      recognitionStarts: before.recognitionStarts,
    });
    expect(harness.retryEvents).toEqual([]);
    expect(harness.sttRequests()).toBe(0);
    expect(harness.finishCalls()).toBe(0);

    await next.click();
    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible();
    expect(harness.retryEvents).toEqual([
      expect.objectContaining({ Status: "UNCERTAIN" }),
    ]);
    expect(harness.finishCalls()).toBe(1);
    expect(harness.generationCalls()).toBe(1);
    expect(harness.sttRequests()).toBe(0);
  });

  test("final recognition displays the next page in under 2s", async ({
    page,
  }) => {
    const harness = await installAutopilotSession(page, {
      pageWriteDelayMs: 600,
      omitRecognitionEndOnStop: true,
      disableMediaRecorder: true,
    });
    await page.getByRole("button", { name: "Bắt đầu đọc" }).click();
    await page.waitForFunction(
      () =>
        (
          window as unknown as {
            __autopilotSpeech: { count: () => number };
          }
        ).__autopilotSpeech.count() >= 1,
    );

    const milliseconds = await page.evaluate(async () => {
      const speech = (
        window as unknown as {
          __autopilotSpeech: { say: (text: string) => void };
        }
      ).__autopilotSpeech;
      const start = performance.now();
      speech.say("Bé mèo nhỏ đang");
      return new Promise<number>((resolve, reject) => {
        function frame() {
          const elapsed = performance.now() - start;
          if (
            document.querySelector('[aria-label="Trang sách 2"] [data-word-id]')
          )
            resolve(elapsed);
          else if (elapsed > 10_000) reject(new Error("Page 2 did not render"));
          else requestAnimationFrame(frame);
        }
        requestAnimationFrame(frame);
      });
    });
    console.log(
      `Page turn from confirmed speech: ${Math.round(milliseconds)} ms`,
    );
    expect(milliseconds).toBeLessThan(2_000);
    expect(harness.completeCalls).toEqual([PAGE_1_ID]);
    expect(harness.currentPageIndex()).toBe(1);
  });

  test("G5: Start once -> 0 extra clicks across fluent 2-page reading with auto page turn and responsive layout", async ({
    page,
  }, testInfo) => {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    const harness = await installAutopilotSession(page, {
      initialState: "ready",
    });

    // Only click in the entire reading session: "Bắt đầu đọc"
    await page.getByRole("button", { name: "Bắt đầu đọc" }).click();

    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (
              window as unknown as {
                __autopilotSpeech: { count: () => number };
              }
            ).__autopilotSpeech.count(),
          ),
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(1);

    await assertNoHorizontalOverflow(page);

    // Child reads page 1 fluently
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("Bé mèo nhỏ đang"),
    );

    // Page automatically advances to page 2 without any click
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.completeCalls).toEqual([PAGE_1_ID]);

    // Mic automatically reopens on page 2
    await expect(
      page.getByRole("button", { name: "An", exact: true }),
    ).toBeVisible({
      timeout: 10_000,
    });
    await expect(
      page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    ).toBeVisible({ timeout: 10_000 });
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (
              window as unknown as {
                __autopilotSpeech: { count: () => number };
              }
            ).__autopilotSpeech.count(),
          ),
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);

    // Child reads page 2 fluently
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("An vui vẻ đọc"),
    );

    await expect
      .poll(() => harness.completeCalls.length, { timeout: 10_000 })
      .toBe(2);
    expect(harness.completeCalls).toEqual([PAGE_1_ID, PAGE_2_ID]);

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: resolve(
        EVIDENCE_DIR,
        `e2e-autopilot-fluent-${testInfo.project.name}.png`,
      ),
      fullPage: false,
    });
  });

  test("G4 + G9: Voice help plays sample, blocks immediate echo, then marks imitated word assisted (not green, with non-color cue)", async ({
    page,
  }, testInfo) => {
    // Exercise final Web Speech results without depending on the host's
    // MediaRecorder signal levels. Audio quality is covered by separate tests.
    await page.addInitScript(() => {
      Object.defineProperty(window, "MediaRecorder", {
        configurable: true,
        value: undefined,
      });
    });
    await page.clock.install();
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    const harness = await installAutopilotSession(page, {
      initialState: "reading",
    });

    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBe(1);

    // Child reads first two words then asks for help on "nhỏ"
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("Bé mèo"),
    );
    await expect(page.getByRole("button", { name: "mèo" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );

    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("đọc mẫu giúp con"),
    );

    // App speaks sample for "nhỏ" (via device speechSynthesis or /voice/text-to-speech)
    // and reopens recognition automatically.
    await expect
      .poll(async () => {
        const spoken = await page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { spoken: () => string[] };
            }
          ).__autopilotSpeech.spoken(),
        );
        return [...spoken, ...harness.ttsRequests].some((t) =>
          t.toLowerCase().includes("nhỏ"),
        );
      })
      .toBe(true);

    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);

    // Immediate echo of "nhỏ" is blocked
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("nhỏ"),
    );
    await expect(page.getByRole("button", { name: "nhỏ" })).not.toHaveAttribute(
      "data-reading-state",
      "correct",
    );
    await expect(page.getByRole("button", { name: "nhỏ" })).not.toHaveAttribute(
      "data-reading-state",
      "assisted",
    );

    // Advance beyond the 1.5s echo guard before the child imitates the sample.
    await page.clock.runFor(1700);
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("nhỏ"),
    );

    const assistedWord = page.getByRole("button", { name: "nhỏ" });
    await expect(assistedWord).toHaveAttribute(
      "data-reading-state",
      "assisted",
    );
    // Non-colour cue: dotted underline + hidden accessible note
    await expect(assistedWord).toHaveClass(/underline/);
    await expect(assistedWord).not.toHaveClass(/bg-success-surface/);

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: resolve(
        EVIDENCE_DIR,
        `e2e-autopilot-assisted-${testInfo.project.name}.png`,
      ),
      fullPage: false,
    });
  });

  test("G10: Save failure during auto-advance stays on page with Chưa lưu notice, recovers on retry and persists across reload", async ({
    page,
  }) => {
    const harness = await installAutopilotSession(page, {
      initialState: "reading",
      failFirstComplete: true,
    });

    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBe(1);

    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("Bé mèo nhỏ đang"),
    );

    // Stays on page 1 with clear Chưa lưu message
    await expect(page.getByText(/Chưa lưu được trang này/i)).toBeVisible();
    await expect(page.getByLabel("Trang sách 1")).toBeVisible();
    expect(harness.completeCalls).toHaveLength(1);

    // Child retries saving -> succeeds and turns to page 2
    await page
      .getByRole("button", { name: "Đánh dấu trang đã đọc xong" })
      .click();
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.completeCalls).toHaveLength(2);

    // Reload preserves page 2 progress from backend
    await page.reload();
    await expect(page.getByLabel("Trang sách 2")).toBeVisible();
  });

  test("G14: Parent can independently toggle Hỗ trợ tự động, Tự chuyển trang, and opt-in Nhắc ba mẹ qua email", async ({
    page,
  }, testInfo) => {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    const harness = await installAutopilotSession(page, {
      initialState: "reading",
    });

    await page.getByRole("button", { name: "Giọng đọc" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toBeVisible();

    const assistSwitch = dialog.getByRole("switch", {
      name: /Hỗ trợ tự động/i,
    });
    const autoAdvanceSwitch = dialog.getByRole("switch", {
      name: /Tự chuyển trang/i,
    });
    const emailSwitch = dialog.getByRole("switch", {
      name: /Nhắc ba mẹ qua email/i,
    });

    await expect(assistSwitch).toBeChecked();
    await expect(autoAdvanceSwitch).toBeChecked();
    await expect(emailSwitch).not.toBeChecked();

    // Toggle autoAdvance OFF (independent of assist)
    await autoAdvanceSwitch.click();
    await expect(autoAdvanceSwitch).not.toBeChecked();
    await expect(assistSwitch).toBeChecked();

    // Opt-in parent email reminder -> saves to backend
    await emailSwitch.click();
    await expect(emailSwitch).toBeChecked();
    expect(harness.presenceSettingsUpdates).toEqual([true]);

    await page.screenshot({
      path: resolve(
        EVIDENCE_DIR,
        `e2e-autopilot-settings-${testInfo.project.name}.png`,
      ),
      fullPage: false,
    });

    // Opt-out immediately -> saves false to backend
    await emailSwitch.click();
    await expect(emailSwitch).not.toBeChecked();
    expect(harness.presenceSettingsUpdates).toEqual([true, false]);
  });

  test("G24: Voice-interactive 3-question comprehension quiz completes with 0 clicks (reads question & A/B/C, blocks echo, accepts voice)", async ({
    page,
  }, testInfo) => {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    const harness = await installAutopilotSession(page, {
      initialState: "question",
    });

    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 15_000,
    });

    // Wait for Q1 TTS to finish and recognition #1 to open with 0 clicks
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: resolve(
        EVIDENCE_DIR,
        `e2e-autopilot-quiz-voice-${testInfo.project.name}.png`,
      ),
      fullPage: false,
    });

    // Immediate echo of an option right after TTS ends is blocked
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("Đáp án B: Con vịt"),
    );
    expect(harness.quizSubmissions).toHaveLength(0);

    // Wait past 1.5s echo tail guard -> answer Q1 by letter "đáp án A"
    await page.waitForTimeout(1700);
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("đáp án A"),
    );

    // Automatically advances to Q2 with 0 clicks
    await expect(page.getByText("Bé đi đâu buổi sáng?")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);

    // Wait past echo guard -> answer Q2 using Vietnamese letter name "con chọn bê"
    await page.waitForTimeout(1700);
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("con chọn bê"),
    );

    // Automatically advances to Q3 with 0 clicks
    await expect(page.getByText("Ai nấu cơm cho bé?")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(3);

    // Wait past echo guard -> answer Q3 by speaking option content "Mẹ của bé"
    await page.waitForTimeout(1700);
    await page.evaluate(() =>
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("Mẹ của bé"),
    );

    // Automatically finishes the quiz and transitions to completion view with 0 clicks!
    await expect
      .poll(() => harness.quizSubmissions.length, { timeout: 15_000 })
      .toBe(3);
    expect(harness.quizSubmissions.map((s) => s.answer)).toEqual([
      "Con mèo",
      "Đi học",
      "Mẹ của bé",
    ]);
    await expect(page.getByText("Ai nấu cơm cho bé?")).not.toBeVisible({
      timeout: 15_000,
    });
  });

  test("G25-G28: Grade-1 spelling, a tone variation and two clear attempts before one short spelling lesson", async ({
    page,
  }, testInfo) => {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await installAutopilotSession(page, {
      initialState: "reading",
      customFirstPageWords: ["Tê", "mèo", "nhỏ", "đang"],
    });

    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBe(1);

    // Wait briefly so AudioQualityMonitor completes room-floor + speech onset calibration
    await page.waitForTimeout(500);

    // 1. Child spells out "Tê" across 4 separate low-confidence events ("ê", "tơ", "ê", "tê")
    for (const [chunk, conf] of [
      ["ê", 0.34],
      ["tơ", 0.36],
      ["ê", 0.35],
      ["tê", 0.88],
    ] as const) {
      await page.evaluate(
        ([text, c]) =>
          (
            window as unknown as {
              __autopilotSpeech: { say: (t: string, conf?: number) => void };
            }
          ).__autopilotSpeech.say(text, c),
        [chunk, conf] as const,
      );
      await page.waitForTimeout(120);
    }

    await expect(page.getByRole("button", { name: "Tê" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );
    await expect(page.getByTestId("reading-companion-bubble")).toHaveAttribute(
      "data-companion-mood",
      "celebrating",
    );

    // A single transcript with a different tone is not a pronunciation diagnosis.
    const tryWord = async (word: string) => {
      await page.evaluate((text) => {
        const api = (
          window as unknown as {
            __autopilotSpeech: {
              say: (t: string) => void;
              setQuiet: (q: boolean) => void;
            };
          }
        ).__autopilotSpeech;
        api.say(text);
        api.setQuiet(true);
      }, word);
    };
    const micStarts = () =>
      page.evaluate(() =>
        (
          window as unknown as {
            __autopilotSpeech: { count: () => number };
          }
        ).__autopilotSpeech.count(),
      );
    const lesson = page.getByTestId("phonics-lesson-card");
    await tryWord("méo");
    await page.waitForTimeout(1_900);
    await expect(page.getByText(/sai dấu|thiếu dấu/i)).toHaveCount(0);
    await expect(lesson).toHaveCount(0);
    expect(await micStarts()).toBe(1);

    await tryWord("bàn");
    await page.waitForTimeout(1_900);
    await expect(lesson).toHaveCount(0);
    expect(await micStarts()).toBe(1);
    await tryWord("ghế");
    await expect(lesson).toBeVisible({ timeout: 8_000 });
    await expect(lesson).toContainText(/mèo/i);
    await expect.poll(micStarts, { timeout: 15_000 }).toBe(2);
    await expect(page.getByTestId("reading-tutor-choices")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Tê" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: resolve(
        EVIDENCE_DIR,
        `e2e-autopilot-empathetic-${testInfo.project.name}.png`,
      ),
      fullPage: false,
    });
  });

  test("QA-01/QA-22: Prose reflow, Thầy giáo AI male persona, and forward reading after a single quiet reminder", async ({
    page,
  }, testInfo) => {
    mkdirSync(EVIDENCE_DIR, { recursive: true });
    await installAutopilotSession(page, {
      initialState: "reading",
      voiceGender: "male",
      customFirstPageEntries: [
        { text: "Nhà", line_index: 0, bbox: [0.08, 0.14, 0.1, 0.06] },
        { text: "em", line_index: 0, bbox: [0.22, 0.14, 0.09, 0.06] },
        { text: "có", line_index: 0, bbox: [0.35, 0.14, 0.09, 0.06] },
        { text: "chú", line_index: 0, bbox: [0.48, 0.14, 0.11, 0.06] },
        { text: "mèo", line_index: 1, bbox: [0.08, 0.25, 0.12, 0.06] },
        { text: "nhỏ.", line_index: 1, bbox: [0.24, 0.25, 0.12, 0.06] },
        { text: "Chú", line_index: 1, bbox: [0.4, 0.25, 0.11, 0.06] },
        { text: "rất", line_index: 1, bbox: [0.55, 0.25, 0.1, 0.06] },
        { text: "ngoan", line_index: 2, bbox: [0.08, 0.36, 0.15, 0.06] },
        { text: "hiền.", line_index: 2, bbox: [0.27, 0.36, 0.13, 0.06] },
      ],
    });

    // QA-01: Mid-sentence OCR line cuts are merged in prose mode without artificial <br>
    const readingContainer = page.locator("[data-reflow-mode]");
    await expect(readingContainer).toHaveAttribute("data-reflow-mode", "prose");
    expect(await readingContainer.locator("br").count()).toBe(0);

    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as {
              __autopilotSpeech: { count: () => number };
            }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBe(1);
    await page.waitForTimeout(450);

    // Read "Nhà em có", misread "chú" -> "chu" (tone mismatch triggers Thầy giáo AI coaching).
    await page.evaluate(() => {
      const api = (
        window as unknown as {
          __autopilotSpeech: {
            say: (t: string) => void;
            setQuiet: (q: boolean) => void;
          };
        }
      ).__autopilotSpeech;
      api.say("Nhà em có");
    });
    await expect(page.getByRole("button", { name: "có" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );

    await page.evaluate(() => {
      const api = (
        window as unknown as {
          __autopilotSpeech: {
            say: (t: string) => void;
            setQuiet: (q: boolean) => void;
          };
        }
      ).__autopilotSpeech;
      api.say("chu");
      api.setQuiet(true);
    });

    const bubble = page.getByTestId("reading-companion-bubble");
    await expect(bubble).toHaveAttribute("data-companion-mood", "listening", {
      timeout: 12_000,
    });
    await expect(page.getByTestId("phonics-lesson-card")).toHaveCount(0);
    await expect(bubble).not.toContainText(/sai dấu|thiếu dấu|đọc sai/i);
    // QA-22: Thầy giáo AI male persona — zero "Cô giáo" / "cô" leaks!
    await expect(bubble).toHaveAttribute("data-teacher-persona", "male");
    const bubbleText = await bubble.innerText();
    expect(bubbleText).toContain("Thầy giáo AI");
    expect(bubbleText).not.toMatch(/Cô giáo|\bcô\b/i);

    // Wait for the one reminder to finish and the echo guard to clear.
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (
              window as unknown as {
                __autopilotSpeech: { count: () => number };
              }
            ).__autopilotSpeech.count(),
          ),
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(2);
    await page.waitForTimeout(1800);

    // Fix "chú" and continue forward; a hard word must not force a sentence re-read.
    await page.evaluate(() => {
      const api = (
        window as unknown as {
          __autopilotSpeech: {
            say: (t: string) => void;
            setQuiet: (q: boolean) => void;
          };
        }
      ).__autopilotSpeech;
      api.setQuiet(false);
      api.say("chú");
    });

    const banner = page.getByTestId("sentence-reinforcement-banner");
    await expect(banner).toHaveCount(0);

    // The next words remain readable immediately; no sentence-reinforcement gate interrupts the flow.
    await page.evaluate(() => {
      (
        window as unknown as {
          __autopilotSpeech: { say: (t: string) => void };
        }
      ).__autopilotSpeech.say("mèo nhỏ");
    });
    await expect(page.getByRole("button", { name: "mèo" })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );
    await expect(page.getByRole("button", { name: "nhỏ." })).toHaveAttribute(
      "data-reading-state",
      "correct",
    );

    await assertNoHorizontalOverflow(page);
    await page.screenshot({
      path: resolve(
        EVIDENCE_DIR,
        `qa-forward-reading-${testInfo.project.name}.png`,
      ),
      fullPage: false,
    });
  });

  test("QA-02: Poetry verse breaks preserved (data-reflow-mode='poetry')", async ({
    page,
  }) => {
    await installAutopilotSession(page, {
      initialState: "reading",
      customFirstPageEntries: [
        { text: "Trăng", line_index: 0, bbox: [0.1, 0.12, 0.14, 0.06] },
        { text: "sáng", line_index: 0, bbox: [0.27, 0.12, 0.12, 0.06] },
        { text: "sân", line_index: 0, bbox: [0.42, 0.12, 0.1, 0.06] },
        { text: "nhà", line_index: 0, bbox: [0.55, 0.12, 0.1, 0.06] },
        { text: "Gió", line_index: 1, bbox: [0.1, 0.22, 0.1, 0.06] },
        { text: "mát", line_index: 1, bbox: [0.23, 0.22, 0.11, 0.06] },
        { text: "đầu", line_index: 1, bbox: [0.37, 0.22, 0.1, 0.06] },
        { text: "hiên", line_index: 1, bbox: [0.5, 0.22, 0.11, 0.06] },
        { text: "Em", line_index: 2, bbox: [0.1, 0.32, 0.1, 0.06] },
        { text: "ngồi", line_index: 2, bbox: [0.23, 0.32, 0.12, 0.06] },
        { text: "đọc", line_index: 2, bbox: [0.38, 0.32, 0.1, 0.06] },
        { text: "sách", line_index: 2, bbox: [0.51, 0.32, 0.12, 0.06] },
        { text: "Chữ", line_index: 3, bbox: [0.1, 0.42, 0.11, 0.06] },
        { text: "đẹp", line_index: 3, bbox: [0.24, 0.42, 0.1, 0.06] },
        { text: "thật", line_index: 3, bbox: [0.37, 0.42, 0.11, 0.06] },
        { text: "hiền.", line_index: 3, bbox: [0.51, 0.42, 0.12, 0.06] },
      ],
    });

    const readingContainer = page.locator("[data-reflow-mode]");
    await expect(readingContainer).toHaveAttribute(
      "data-reflow-mode",
      "poetry",
    );
    expect(await readingContainer.locator("br").count()).toBe(3);
  });

  test("AUTO-READ-01: fluent and retried reading both reach the review", async ({
    page,
  }) => {
    await allowSyntheticSpeechUpload(page);
    // Sub-flow A: fluent 2-page reading with quiz enabled -> transitions straight to ComprehensionQuestion with 0 clicks after Start
    const harnessA = await installAutopilotSession(page, {
      initialState: "ready",
      enableQuiz: true,
      questionDelayMs: 13_000,
    });
    await page.getByRole("button", { name: "Bắt đầu đọc" }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Bé mèo nhỏ đang");
    });
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);

    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("An vui vẻ đọc");
    });
    await expect(page.getByText("AI đang tạo câu hỏi đọc hiểu…")).toBeVisible();
    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 25_000,
    });
    expect(harnessA.completeCalls).toHaveLength(2);
    expect(harnessA.comparedPageIds).toEqual([PAGE_1_ID, PAGE_2_ID]);
    expect(harnessA.finishCalls()).toBe(1);
    expect(harnessA.generationCalls()).toBe(1);

    // Sub-flow B: misread/skipped word on page 1 -> end of page 2 opens retryPrompt with 0 clicks
    const harnessB = await installAutopilotSession(page, {
      initialState: "ready",
      disableMediaRecorder: true,
      enableQuiz: true,
    });
    await page.getByRole("button", { name: "Bắt đầu đọc" }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Bé nhỏ đang");
    });
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("An vui vẻ đọc");
    });
    await expect(
      page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
    ).toBeVisible({ timeout: 15_000 });
    await page.getByRole("button", { name: "Đồng ý, đọc lại" }).click();
    await expect(
      page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    ).toBeVisible();
    // No acoustic onset is available in this fixture. A matching final in
    // the playback tail cannot count as the child's independent reading.
    const repeatWord = () =>
      page.evaluate(() => {
        (
          window as unknown as {
            __autopilotSpeech: { say: (text: string) => void };
          }
        ).__autopilotSpeech.say("mèo");
      });
    await repeatWord();
    await page.waitForTimeout(1_650);
    expect(harnessB.retryEvents).toHaveLength(0);
    expect(harnessB.finishCalls()).toBe(0);
    await repeatWord();
    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 15_000,
    });
    expect(harnessB.comparedPageIds).toEqual([PAGE_1_ID, PAGE_2_ID]);
    expect(harnessB.retryEvents).toHaveLength(1);
    expect(harnessB.retryEvents[0].Status).toBe("CONFIRMED");
    expect(harnessB.finishCalls()).toBe(1);
    expect(harnessB.generationCalls()).toBe(1);
  });

  test("AUTO-READ-02: autoAdvance=false + voice 'sang trang', 'dừng lại' (I1 invariant: 0 mic/TTS auto-run), and 'đọc tiếp'", async ({
    page,
  }) => {
    const harness = await installAutopilotSession(page, {
      initialState: "reading",
    });
    await page.getByRole("button", { name: "Giọng đọc" }).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("switch", { name: /Tự chuyển trang/i }).click();
    await page.keyboard.press("Escape");

    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Bé mèo nhỏ đang");
    });
    await page.waitForTimeout(500);
    expect(harness.completeCalls).toHaveLength(0);
    await expect(page.getByLabel("Trang sách 1")).toBeVisible();

    // Voice "sang trang" turns to page 2
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("sang trang");
    });
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.completeCalls).toEqual([PAGE_1_ID]);

    // Voice "đọc tiếp" when active stays cleanly active
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("đọc tiếp");
    });

    // Voice "dừng lại" opens pause dialog and obeys I1 (0 mic/TTS auto-run)
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("dừng lại");
    });
    await expect(
      page.getByRole("dialog", { name: "Bé đang nghỉ một chút" }),
    ).toBeVisible({ timeout: 10_000 });
    const countPaused = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    const ttsPaused = harness.ttsRequests.length;
    await page.waitForTimeout(2000);
    expect(
      await page.evaluate(() =>
        (
          window as unknown as { __autopilotSpeech: { count: () => number } }
        ).__autopilotSpeech.count(),
      ),
    ).toBe(countPaused);
    expect(harness.ttsRequests.length).toBe(ttsPaused);
  });

  test("AUTO-READ-03: offline during page save keeps transcript and online triggers idempotent single retry", async ({
    page,
  }) => {
    const harness = await installAutopilotSession(page, {
      initialState: "reading",
      failFirstComplete: true,
    });

    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Bé mèo nhỏ đang");
    });
    await expect(page.getByText(/Chưa lưu được trang này/i)).toBeVisible();
    await expect(page.getByLabel("Trang sách 1")).toBeVisible();
    expect(harness.completeCalls).toHaveLength(1);

    await page.evaluate(() => {
      window.dispatchEvent(new Event("online"));
    });
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.completeCalls).toHaveLength(2);
  });

  test("AUTO-RETRY-04: voice wrap-up Có/Không + no-speech recovery, Có preserves word #1 TTS, 'đánh vần'/'bỏ qua từ này', and STT 503 preserves attempts", async ({
    page,
  }) => {
    await allowSyntheticSpeechUpload(page);
    // Part A: "Không" skips word practice and proceeds to the review.
    const harnessA = await installAutopilotSession(page, {
      initialState: "reading",
      enableQuiz: true,
    });
    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Bé nhỏ đang");
    });
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);
    const beforePromptRec = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("An vui vẻ đọc");
    });
    await expect(
      page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThan(beforePromptRec);
    await page.waitForTimeout(1700);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Không");
    });
    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 15_000,
    });
    expect(harnessA.finishCalls()).toBe(1);
    expect(harnessA.generationCalls()).toBe(1);
    expect(harnessA.retryEvents).toHaveLength(0);

    // Clear persistent browser TTS IndexedDB cache populated during Part A so
    // Part B exercises a fresh /voice/text-to-speech synthesis for word #1 ("mèo").
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          try {
            const req = window.indexedDB.open("viread-tts-audio-v1");
            req.onsuccess = () => {
              const db = req.result;
              const storeNames = Array.from(db.objectStoreNames);
              if (storeNames.length === 0) {
                db.close();
                resolve();
                return;
              }
              const tx = db.transaction(storeNames, "readwrite");
              for (const name of storeNames) {
                tx.objectStore(name).clear();
              }
              tx.oncomplete = () => {
                db.close();
                resolve();
              };
              tx.onerror = () => {
                db.close();
                resolve();
              };
            };
            req.onerror = () => resolve();
          } catch {
            resolve();
          }
        }),
    );

    // Part B: no-speech recovery + "Có" preserves word #1 TTS + "đánh vần" + STT 503 non-deduction + "bỏ qua từ này"
    const harnessB = await installAutopilotSession(page, {
      initialState: "reading",
      enableQuiz: true,
      disableAutoMicPulse: true,
      sttResults: [{ status: 503 }],
    });
    await page
      .getByRole("button", { name: "Bé đọc với nhận diện giọng nói" })
      .click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Bé nhỏ đang");
    });
    await expect(page.getByLabel("Trang sách 2")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);
    const beforeWrapRec = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("An vui vẻ đọc");
    });
    await expect(
      page.getByRole("dialog", { name: "Mình đọc lại những từ này nhé?" }),
    ).toBeVisible({ timeout: 15_000 });

    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThan(beforeWrapRec);

    // Emit no-speech error -> wrap-up listener restarts, then say "Có"
    await page.evaluate(() => {
      (
        window as unknown as {
          __autopilotSpeech: { emitError: (e: string) => void };
        }
      ).__autopilotSpeech.emitError("no-speech");
    });
    await page.waitForTimeout(1700);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Có");
    });

    await expect(page.getByText("Bé đọc lại từ · 1/1")).toBeVisible({
      timeout: 10_000,
    });
    // Word #1 TTS must play without being cut off by wrap-up cleanup
    await expect
      .poll(() => harnessB.ttsRequests.some((t) => t.includes("mèo")), {
        timeout: 10_000,
      })
      .toBe(true);

    // Wait for retry mic, then trigger STT 503 via silence/unclear audio -> verify retryEvents stays 0 (not deducted!)
    const retryMicCount = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    await expect
      .poll(
        () =>
          page.evaluate(() =>
            (
              window as unknown as {
                __autopilotSpeech: { count: () => number };
              }
            ).__autopilotSpeech.count(),
          ),
        { timeout: 10_000 },
      )
      .toBeGreaterThanOrEqual(retryMicCount);

    // Trigger STT 503 with voiced input and no browser transcript.
    await expect(
      page.getByRole("button", { name: "Dừng nhận diện giọng nói" }),
    ).toBeVisible();
    const responsesBeforePulse = harnessB.sttResponseStatuses.length;
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { pulseVad: () => void } }
      ).__autopilotSpeech.pulseVad();
    });
    await expect(
      page.getByText(/Dịch vụ nhận diện đang tạm dừng/i),
    ).toBeVisible({ timeout: 10_000 });
    expect(harnessB.sttResponseStatuses.slice(responsesBeforePulse)).toContain(
      503,
    );
    expect(harnessB.retryEvents).toHaveLength(0);

    // Reopen retry mic, say "đánh vần giúp con" -> opens PhonicsLessonCard, then "bỏ qua từ này" -> skips cleanly!
    const retryCountBeforeSpell = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    await page.getByRole("button", { name: "Nghe lại và thử" }).click();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThan(retryCountBeforeSpell);
    await page.waitForTimeout(1700);
    const countBeforeSpellCommand = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("đánh vần giúp con");
    });
    await expect(page.getByTestId("phonics-lesson-card")).toBeVisible({
      timeout: 10_000,
    });

    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThan(countBeforeSpellCommand);
    await page.waitForTimeout(1700);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("bỏ qua từ này");
    });
    await expect
      .poll(() => harnessB.retryEvents.length, { timeout: 10_000 })
      .toBe(1);
    expect(harnessB.retryEvents[0].Status).toBe("UNCERTAIN");
  });

  test("AUTO-QUIZ-01: wrong answer -> reveal -> echo guard -> 850ms self-correction ('A' -> 'à không, B')", async ({
    page,
  }) => {
    const harness = await installAutopilotSession(page, {
      initialState: "question",
    });
    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    // A wrong answer reveals the right choice and closes the microphone.
    await page.waitForTimeout(1700);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Con vịt");
    });
    const right = page.getByRole("button", { name: /Con mèo/ });
    await expect(right).toHaveAttribute("data-choice-state", "correct");
    await expect(right).toBeDisabled();
    await expect(page.getByText("Bé đi đâu buổi sáng?")).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(2);

    // Echo from Q2's options must not submit a second answer.
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("Đáp án B: Đi học");
    });
    expect(harness.quizSubmissions).toHaveLength(1);

    // Q2: Bare "A" waits 850ms (must NOT submit at 400ms!), interim "à không" cancels, then "à không, B" submits "Đi học"
    await page.waitForTimeout(1700);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("A");
    });
    await page.waitForTimeout(400);
    expect(harness.quizSubmissions).toHaveLength(1);
    await page.evaluate(() => {
      (
        window as unknown as {
          __autopilotSpeech: { sayInterim: (t: string) => void };
        }
      ).__autopilotSpeech.sayInterim("à không");
    });
    await page.waitForTimeout(550);
    expect(harness.quizSubmissions).toHaveLength(1);
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("à không, con chọn B");
    });
    await expect(page.getByText("Ai nấu cơm cho bé?")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.quizSubmissions.at(-1)?.answer).toBe("Đi học");
  });

  test("AUTO-QUIZ-02: one reminder, silent pause, then tap during replay saves once and advances at 360x640", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await page.clock.install();
    const harness = await installAutopilotSession(page, {
      initialState: "question",
      ttsDelayMs: 600,
    });

    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 15_000,
    });
    // TTS route delay and native media progress use real time, not the page
    // clock. Fast-forwarding during playback would expire a valid clip before
    // its response arrives. Only fake the silence timers after the mic opens.
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    const activity = () =>
      page.evaluate(() =>
        (
          window as unknown as {
            __autopilotSpeech: { activity: () => Record<string, number> };
          }
        ).__autopilotSpeech.activity(),
      );
    await expect(
      page.getByText("Đang nghe bé nói", { exact: true }),
    ).toBeVisible();
    const initialPrompt = await activity();
    expect(initialPrompt.recognitionStarts).toBeGreaterThan(0);
    expect(initialPrompt.mediaPlays + initialPrompt.spoken).toBeGreaterThan(0);

    const ttsBeforeReminders = harness.ttsRequests.length;
    // Jump to the silence deadline atomically. Running every intervening
    // virtual tick can advance the reminder's new native audio before its
    // real HTTP response or media playback arrives on a slower browser.
    await page.clock.fastForward(10_200);
    await expect
      .poll(() => harness.ttsRequests.length, { timeout: 10_000 })
      .toBeGreaterThan(ttsBeforeReminders);
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(initialPrompt.recognitionStarts + 1);

    await expect(
      page.getByText("Đang nghe bé nói", { exact: true }),
    ).toBeVisible();
    const afterReminder = harness.ttsRequests.length;
    const afterPrompt = await activity();
    expect(afterPrompt.recognitionStarts).toBeGreaterThan(0);
    expect(afterPrompt.mediaPlays + afterPrompt.spoken).toBeGreaterThan(0);
    await page.clock.fastForward(12_200);
    await expect(
      page.getByText("Đã tạm dừng mic", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible();
    await page.clock.fastForward(15_000);
    expect(harness.ttsRequests).toHaveLength(afterReminder);
    expect(await activity()).toEqual(afterPrompt);
    expect(harness.quizSubmissions).toHaveLength(0);

    // A child can interrupt a requested replay, even with the mic paused.
    await page.getByRole("button", { name: "Nghe lại", exact: true }).click();
    await expect(
      page.getByText("Đang đọc câu hỏi", { exact: true }),
    ).toBeVisible();
    expect(await activity()).toMatchObject({
      instances: afterPrompt.instances,
      recognitionStarts: afterPrompt.recognitionStarts,
      microphoneRequests: afterPrompt.microphoneRequests,
    });
    await page.getByRole("button", { name: /Con mèo/ }).click();
    await expect(page.getByText("Bé đi đâu buổi sáng?")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.quizSubmissions.map((item) => item.answer)).toEqual([
      "Con mèo",
    ]);
  });

  test("AUTO-QUIZ-03: single attempt + 'bỏ qua câu này' + API 500 recovery without duplicate submits", async ({
    page,
  }) => {
    let sendGrade!: () => void;
    const holdSuccessfulAnswer = new Promise<void>((resolve) => {
      sendGrade = resolve;
    });
    const harness = await installAutopilotSession(page, {
      initialState: "question",
      failAnswerCount: 1,
      holdSuccessfulAnswer,
    });

    await expect(page.getByText("Bạn nào thích ăn cá?")).toBeVisible({
      timeout: 15_000,
    });
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThanOrEqual(1);

    // First tap returns HTTP 500 -> recovers cleanly so next tap submits once
    const answer = page.getByRole("button", { name: /Con vịt/ });
    const failed = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname.endsWith("/answer") &&
        response.status() === 500,
    );
    await answer.click();
    await failed;
    await expect(answer).toBeEnabled();
    expect(harness.quizSubmissions).toHaveLength(0);

    const q2CountBefore = await page.evaluate(() =>
      (
        window as unknown as { __autopilotSpeech: { count: () => number } }
      ).__autopilotSpeech.count(),
    );
    // The UI now reveals a grade immediately. Observe the pending state while
    // the successful response is actually in flight, even on fast CI runners.
    try {
      await answer.click();
      await expect.poll(() => harness.quizSubmissions.length).toBe(1);
      await expect(answer).toHaveAttribute("data-choice-state", "checking");
      await expect(answer).toBeDisabled();
      await expect(
        page.getByRole("button", { name: /Con mèo/ }),
      ).toBeDisabled();
    } finally {
      sendGrade();
    }
    await expect(answer).toHaveAttribute("data-choice-state", "wrong");
    await expect(page.getByRole("button", { name: /Con mèo/ })).toHaveAttribute(
      "data-choice-state",
      "correct",
    );
    await expect(page.getByRole("button", { name: /Con mèo/ })).toBeDisabled();
    await expect(page.getByText("Bé đi đâu buổi sáng?")).toBeVisible();
    expect(harness.quizSubmissions).toHaveLength(1);

    // Q2: Voice "bỏ qua câu này" advances to Q3 without extra submission
    await expect
      .poll(() =>
        page.evaluate(() =>
          (
            window as unknown as { __autopilotSpeech: { count: () => number } }
          ).__autopilotSpeech.count(),
        ),
      )
      .toBeGreaterThan(q2CountBefore);
    await page.waitForTimeout(1700);
    const subsBeforeSkip = harness.quizSubmissions.length;
    await page.evaluate(() => {
      (
        window as unknown as { __autopilotSpeech: { say: (t: string) => void } }
      ).__autopilotSpeech.say("bỏ qua câu này");
    });
    await expect(page.getByText("Ai nấu cơm cho bé?")).toBeVisible({
      timeout: 15_000,
    });
    expect(harness.quizSubmissions).toHaveLength(subsBeforeSkip);
  });
});
