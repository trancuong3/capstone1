import { allowFixtureSpeechUpload } from "@/test/fixtures/speech-upload-policy";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { EntertainmentScreen } from "@/components/entertainment/entertainment-screen";
import {
  buildDeterministicQuestAttemptUuid,
  getMagicQuestSessionStorageKey,
  MagicWordQuestPanel,
  evaluateTranscriptAgainstTarget,
} from "@/components/entertainment/sentence-shooter/magic-word-quest-panel";
import {
  MAGIC_QUEST_BOOK_ID,
  SentenceShooterScreen,
} from "@/components/entertainment/sentence-shooter/sentence-shooter-screen";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import type { SpeechPlayer } from "@/hooks/use-speech-player";
import {
  completeMagicWordQuestResponseSchema,
  magicWordQuestSchema,
  type AdaptiveLearningService,
} from "@/lib/api/adaptive-learning-service";
import type { DifficultWordService } from "@/lib/api/difficult-word-service";
import {
  resetAndroidNativeSpeechBridgeForTests,
  type ViReadNativeSpeechPort,
} from "@/lib/reading/native-speech-bridge";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";
import type {
  EntertainmentRecommendationsDTO,
  MagicWordQuestDTO,
} from "@/types/adaptive-learning";
import type { DifficultWordPracticeAttemptDTO } from "@/types/reports";

const recorderMock = vi.hoisted(() => ({
  isRecording: false,
  isSpeaking: false,
  audioLevel: 0,
  prepare: vi.fn(async () => {}),
  start: vi.fn(async () => {}),
  stop: vi.fn(async () => new Blob(["spoken-audio"], { type: "audio/webm" })),
  cancel: vi.fn(),
  getStream: vi.fn(() => null),
  getIsSpeaking: vi.fn(() => false),
  getAudioLevel: vi.fn(() => 0),
  getQuality: vi.fn(() => ({
    status: "SPEECH_DETECTED" as const,
    rms: 0.08,
    peak: 0.3,
    noiseFloor: 0.005,
    speechDurationMs: 650,
    totalDurationMs: 900,
    clippingRatio: 0,
    isSpeaking: false,
  })),
  getSettings: vi.fn(() => ({})),
}));

const shortWordMock = vi.hoisted(() => ({
  warm: vi.fn(),
  prepare: vi.fn(),
}));

vi.mock("@/lib/reading/voice-preloader", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reading/voice-preloader")>()),
  preloadReadingVoiceEngines: vi.fn(),
  tryTranscribeWithWarmWasm: shortWordMock.warm,
}));

vi.mock("@/lib/reading/short-word-audio", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/reading/short-word-audio")>()),
  prepareShortWordAudio: shortWordMock.prepare,
}));

const routerMock = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
}));

vi.mock("@/hooks/use-speech-recorder", () => ({
  useSpeechRecorder: () => recorderMock,
}));

vi.mock("next/navigation", () => ({
  useRouter: () => routerMock,
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "magic-quest-test-token" } },
        error: null,
      }),
    },
  }),
}));

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const QUEST_ID = "99000000-0000-4000-8000-000000000001";
const CHOICE_IDS = {
  r1Target: "99000000-0000-5000-8000-000000000101",
  r1Wrong: "99000000-0000-5000-8000-000000000102",
  r2Target: "99000000-0000-5000-8000-000000000201",
  r2Wrong: "99000000-0000-5000-8000-000000000202",
  r3Target: "99000000-0000-5000-8000-000000000301",
  r3Wrong: "99000000-0000-5000-8000-000000000302",
} as const;

function buildSampleQuest(
  overrides: Partial<MagicWordQuestDTO> = {},
): MagicWordQuestDTO {
  const exp = Math.floor(Date.now() / 1000) + 900;
  return {
    quest_id: QUEST_ID,
    child_id: TEST_CHILD_ID,
    child_grade: 2,
    title_vi: "Cuộn Phép Thuật 60 Giây Của Cú Mèo",
    intro_vi:
      "Chạm chữ đúng nạp pháo và đọc vang cùng cô để thắp sáng sao nhé!",
    ephemeral_badge_vi: "✨ Cuộn Phép Thuật Tức Thì · Chơi xong tự tan biến",
    dissolve_message_template_vi:
      "Cuộn phép thuật đã bay về bầu trời sao — còn {count} chữ giỏi đã ở lại cùng {alias} rồi!",
    source_kind: "WEAK_WORDS",
    provider_tier: "DETERMINISTIC_FALLBACK",
    target_words: ["lung linh", "chăm chỉ"],
    rounds: [
      {
        round_number: 1,
        target_word: "lung linh",
        normalized_word: "lung linh",
        is_weak_target: true,
        phonics_category: "coda_ng_nh",
        phonics_label_vi: "Vần -ng / -nh",
        sentence_text: "Đèn ông sao tỏa sáng lung linh trên bầu trời đêm.",
        prompt_hint_vi: "Chạm chữ đúng nạp pháo rồi đọc vang nhé!",
        prompt_slots: [
          { position: 0, text: "Đèn", is_blank: false, is_target_word: false },
          { position: 1, text: "ông", is_blank: false, is_target_word: false },
          { position: 2, text: "sao", is_blank: false, is_target_word: false },
          { position: 3, text: "tỏa", is_blank: false, is_target_word: false },
          { position: 4, text: "sáng", is_blank: false, is_target_word: false },
          { position: 5, text: null, is_blank: true, is_target_word: true },
          { position: 6, text: "trên", is_blank: false, is_target_word: false },
          { position: 7, text: "bầu", is_blank: false, is_target_word: false },
          { position: 8, text: "trời", is_blank: false, is_target_word: false },
          { position: 9, text: "đêm.", is_blank: false, is_target_word: false },
        ],
        choices: [
          { id: CHOICE_IDS.r1Wrong, text: "bông hoa", is_target: false },
          { id: CHOICE_IDS.r1Target, text: "lung linh", is_target: true },
        ],
        expected_choice_id: CHOICE_IDS.r1Target,
      },
      {
        round_number: 2,
        target_word: "lung linh",
        normalized_word: "lung linh",
        is_weak_target: true,
        phonics_category: "coda_ng_nh",
        phonics_label_vi: "Vần -ng / -nh",
        sentence_text: "Ngôi sao phép thuật sáng bừng cùng tiếng lung linh!",
        prompt_hint_vi: "Gặp lại chữ quen trong câu mới nào!",
        prompt_slots: [
          { position: 0, text: "Ngôi", is_blank: false, is_target_word: false },
          { position: 1, text: "sao", is_blank: false, is_target_word: false },
          { position: 2, text: null, is_blank: true, is_target_word: true },
        ],
        choices: [
          { id: CHOICE_IDS.r2Target, text: "lung linh", is_target: true },
          { id: CHOICE_IDS.r2Wrong, text: "đám mây", is_target: false },
        ],
        expected_choice_id: CHOICE_IDS.r2Target,
      },
      {
        round_number: 3,
        target_word: "chăm chỉ",
        normalized_word: "chăm chỉ",
        is_weak_target: false,
        phonics_category: "general",
        phonics_label_vi: "Từ tự tin",
        sentence_text: "Chú ong nhỏ chăm chỉ tìm mật ngọt mỗi sáng.",
        prompt_hint_vi: "Câu kết tự tin của bé!",
        prompt_slots: [
          { position: 0, text: "Chú", is_blank: false, is_target_word: false },
          { position: 1, text: "ong", is_blank: false, is_target_word: false },
          { position: 2, text: null, is_blank: true, is_target_word: true },
        ],
        choices: [
          { id: CHOICE_IDS.r3Target, text: "chăm chỉ", is_target: true },
          { id: CHOICE_IDS.r3Wrong, text: "cánh diều", is_target: false },
        ],
        expected_choice_id: CHOICE_IDS.r3Target,
      },
    ],
    expires_at: new Date(exp * 1000).toISOString(),
    quest_exp: exp,
    quest_sig: "a".repeat(64),
    ...overrides,
  };
}

function buildPracticeAttempt(
  status: "CORRECT" | "INCORRECT" | "NO_CLEAR_AUDIO",
  word = "lung linh",
): DifficultWordPracticeAttemptDTO {
  return {
    attempt_id: "88000000-0000-4000-8000-000000000001",
    child_id: TEST_CHILD_ID,
    normalized_word: word,
    display_text: word,
    attempt_number: 1,
    state: "COMPLETED",
    assessment_status: status,
    recognition_source: "SERVER_STT",
    spoken_transcript: status === "CORRECT" ? word : "lưng linh",
    confidence: 0.94,
    audio_duration_ms: 650,
    assessment_version: 1,
    evidence_word_ids: [],
    started_at: "2026-11-28T08:00:00Z",
    completed_at: "2026-11-28T08:00:01Z",
    feedback_message: null,
    word_progress: {
      normalized_word: word,
      practice_status: status === "CORRECT" ? "COMPLETED" : "IN_PROGRESS",
      practice_attempts_count: 1,
      practice_correct_count: status === "CORRECT" ? 2 : 0,
      practice_incorrect_count: status === "INCORRECT" ? 1 : 0,
      practice_uncertain_count: 0,
      consecutive_correct_count: status === "CORRECT" ? 2 : 0,
      required_consecutive_correct: 2,
      last_practiced_at: "2026-11-28T08:00:01Z",
      last_practice_status: status,
    },
    next_recommended_word: null,
    evidence_count_unchanged: true,
  };
}

function makeMockSpeechPlayer(): SpeechPlayer & {
  readonly playMock: ReturnType<typeof vi.fn>;
  readonly playPhonicsMock: ReturnType<typeof vi.fn>;
  readonly setCacheContextMock: ReturnType<typeof vi.fn>;
} {
  const playMock = vi.fn(async () => {});
  const playPhonicsMock = vi.fn(async () => {});
  const setCacheContextMock = vi.fn();
  return {
    isPlaying: false,
    isPaused: false,
    state: "idle",
    fallbackNotice: null,
    setCacheContext: setCacheContextMock,
    play: playMock,
    prefetch: vi.fn(async () => {}),
    playPhonicsLesson: playPhonicsMock,
    playWithWordTimings: vi.fn(async () => {}),
    pause: vi.fn(),
    resume: vi.fn(async () => {}),
    stop: vi.fn(),
    playMock,
    playPhonicsMock,
    setCacheContextMock,
  };
}

describe("Magic Word Quest ('Nhiệm vụ Phép Thuật 60s của Cú Mèo')", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    window.localStorage.setItem("viread:entertainment-onboarded:v1", "1");
    recorderMock.start.mockReset();
    recorderMock.start.mockResolvedValue(undefined);
    recorderMock.stop.mockReset();
    recorderMock.stop.mockResolvedValue(
      new Blob(["spoken-audio"], { type: "audio/webm" }),
    );
    recorderMock.cancel.mockReset();
    shortWordMock.warm.mockReset();
    shortWordMock.warm.mockResolvedValue({ handled: false, text: "" });
    shortWordMock.prepare.mockReset();
    shortWordMock.prepare.mockImplementation(async (blob: Blob) => blob);
  });

  afterEach(() => {
    resetAndroidNativeSpeechBridgeForTests();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.sessionStorage.clear();
    vi.unstubAllGlobals();
  });

  it("validates Backend 1:1 Zod contract and generates RFC-4122 deterministic attempt UUIDs", () => {
    const quest = buildSampleQuest();
    const parsedQuest = magicWordQuestSchema.parse(quest);
    expect(parsedQuest.provider_tier).toBe("DETERMINISTIC_FALLBACK");
    expect(parsedQuest.source_kind).toBe("WEAK_WORDS");
    expect(parsedQuest.rounds[0]?.is_weak_target).toBe(true);
    expect(parsedQuest.rounds[2]?.is_weak_target).toBe(false);

    const parsedComplete = completeMagicWordQuestResponseSchema.parse({
      quest_id: QUEST_ID,
      child_id: TEST_CHILD_ID,
      recorded_evidence_skills: ["sentence_cloze", "phonics_decoding"],
      already_recorded: false,
      stars_earned: 3,
      ephemeral_cleared: true,
    });
    expect(parsedComplete.stars_earned).toBe(3);

    const uuidA = buildDeterministicQuestAttemptUuid(QUEST_ID, 1, 1);
    const uuidB = buildDeterministicQuestAttemptUuid(QUEST_ID, 1, 1);
    const uuidNext = buildDeterministicQuestAttemptUuid(QUEST_ID, 1, 2);
    expect(uuidA).toBe(uuidB);
    expect(uuidA).not.toBe(uuidNext);
    expect(z.uuid().safeParse(uuidA).success).toBe(true);
  });

  it("renders Hub Magic Quest CTA, keeps private practice words out of all 4 Zone URLs, and refreshes recommendations on visibility return", async () => {
    const initialRecs: EntertainmentRecommendationsDTO = {
      child_id: TEST_CHILD_ID,
      child_alias: "Bé Mây",
      child_grade: 2,
      mascot_greeting_vi: "Chào Bé Mây!",
      natural_break_reminder_vi: "Nghỉ mắt dịu nhẹ nhé.",
      today_activities_count: 1,
      focus_difficult_words: ["lung linh", "nắng sớm"],
      primary_recommendation: {
        game_key: "SENTENCE_SHOOTER",
        zone_title_vi: "Phiêu lưu cùng chữ",
        game_title_vi: "Xạ thủ ghép câu",
        reason_vi: "Ôn nhẹ các từ khó.",
        suggested_mode: "WORD_ORDER",
        suggested_difficulty: 1,
        target_words: ["lung linh"],
        href: "/entertainment/sentence-shooter?focus=lung%20linh",
        priority: 1,
      },
      recommendations: [],
    };

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = String(input);
      if (url.includes("/recommendations")) {
        return new Response(
          JSON.stringify({
            ...initialRecs,
            focus_difficult_words: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/vocabulary-notebook")) {
        return new Response(
          JSON.stringify({
            child_id: TEST_CHILD_ID,
            total: 0,
            items: [],
            storytelling_words: [],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/profiles/children")) {
        return Response.json(
          url.endsWith(`/profiles/children/${TEST_CHILD_ID}`)
            ? childFixture
            : [childFixture],
        );
      }
      if (url.includes("/daily-five-minute-train")) {
        return new Response("{}", { status: 404 });
      }
      return Response.json([]);
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AppServicesProvider>
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <EntertainmentScreen initialRecommendations={initialRecs} />
        </WithSelectedChild>
      </AppServicesProvider>,
    );

    const magicCta = screen.getByTestId("hub-magic-quest-cta");
    expect(magicCta).toHaveAttribute(
      "href",
      expect.stringContaining(
        "/entertainment/sentence-shooter?mode=magic-quest",
      ),
    );
    // The receiving games resolve their own validated child. Even a legacy
    // recommendation URL must not serialize another child's reading queue.
    for (const link of [
      magicCta,
      screen.getByRole("link", { name: /Chọn tranh/i }),
      screen.getByRole("link", { name: /Bắt đầu chơi/i }),
      screen.getByRole("link", { name: /Mở thư viện bài hát/i }),
      screen.getByRole("link", { name: /Khám phá trí nhớ/i }),
      screen.getByTestId("hub-owl-quick-play"),
    ]) {
      const url = new URL(link.getAttribute("href")!, window.location.href);
      expect(url.searchParams.has("focus")).toBe(false);
      expect(url.searchParams.has("focusWords")).toBe(false);
      expect(url.searchParams.has("targetWords")).toBe(false);
    }

    // Returning to visible tab refreshes recommendations and clears graduated weak words
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      value: "visible",
    });
    document.dispatchEvent(new Event("visibilitychange"));

    await waitFor(() => {
      expect(
        screen.queryByTestId("hub-magic-quest-cta"),
      ).not.toBeInTheDocument();
    });
  });

  it.each([true, false])(
    "opens the instant deck directly on autoplay when requested or the library is empty (explicit=%s)",
    async (explicit) => {
      const created = vi.fn();
      const sampleQuest = buildSampleQuest();
      vi.stubGlobal(
        "fetch",
        vi.fn<typeof fetch>(async (input) => {
          const url = new URL(String(input));
          if (url.pathname === `/profiles/children/${TEST_CHILD_ID}`)
            return Response.json({ ...childFixture, id: TEST_CHILD_ID });
          if (url.pathname.endsWith("/books"))
            return Response.json(
              explicit
                ? [
                    {
                      id: "33333333-3333-4333-8333-333333333333",
                      title: "Truyện nhỏ",
                      name: null,
                      author: null,
                      available_rounds: 3,
                      min_grade: 1,
                      max_grade: 5,
                    },
                  ]
                : [],
            );
          if (url.pathname.endsWith("/sessions")) created();
          if (url.pathname.endsWith("/magic-word-quest"))
            return Response.json(sampleQuest);
          return new Response("Not found", { status: 404 });
        }),
      );
      render(
        <AppServicesProvider>
          <WithSelectedChild childId={TEST_CHILD_ID}>
            <SentenceShooterScreen
              autoPlay
              initialMode={explicit ? "magic-quest" : undefined}
            />
          </WithSelectedChild>
        </AppServicesProvider>,
      );
      await screen.findByTestId("magic-word-quest-panel");
      expect(created).not.toHaveBeenCalled();
      expect(recorderMock.start).not.toHaveBeenCalled();
    },
  );

  it("unblocks SentenceShooterScreen when 0 suitable library books exist by auto-selecting MAGIC_QUEST_BOOK_ID", async () => {
    const user = userEvent.setup();
    const sampleQuest = buildSampleQuest();

    const fetchMock = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json({
          ...childFixture,
          id: TEST_CHILD_ID,
          alias: "Bé Sao",
          grade: 2,
        });
      }
      if (url.pathname === "/games/sentence-shooter/books") {
        // 0 suitable books in catalog!
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (
        url.pathname === `/learning/children/${TEST_CHILD_ID}/magic-word-quest`
      ) {
        return new Response(JSON.stringify(sampleQuest), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("Not found", { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);

    render(
      <AppServicesProvider>
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <SentenceShooterScreen />
        </WithSelectedChild>
      </AppServicesProvider>,
    );

    const deckCard = await screen.findByTestId("magic-quest-deck-card");
    await waitFor(() => {
      expect(deckCard).toHaveAttribute("aria-pressed", "true");
    });
    expect(MAGIC_QUEST_BOOK_ID).toBe("__magic_word_quest__");

    const startBtn = screen.getByRole("button", { name: /Bắt đầu chơi/i });
    expect(startBtn).toBeEnabled();

    await user.click(startBtn);
    expect(
      await screen.findByTestId("magic-word-quest-panel"),
    ).toBeInTheDocument();
  });

  it("completes 2-Act Story Cannon, enforces SRS hygiene (evaluatePracticeWord at most once per unique weak word), and dissolves ephemeral storage", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const quest = buildSampleQuest();
    const createQuestMock = vi.fn<
      AdaptiveLearningService["createMagicWordQuest"]
    >(async () => quest);
    const completeQuestMock = vi.fn<
      AdaptiveLearningService["completeMagicWordQuest"]
    >(async () => ({
      quest_id: quest.quest_id,
      child_id: TEST_CHILD_ID,
      recorded_evidence_skills: ["sentence_cloze"],
      already_recorded: false,
      stars_earned: 3,
      ephemeral_cleared: true,
    }));
    const evaluatePracticeWordMock = vi.fn<
      NonNullable<DifficultWordService["evaluatePracticeWord"]>
    >(async () => buildPracticeAttempt("CORRECT", "lung linh"));
    const transcribeMock = vi
      .fn()
      .mockResolvedValueOnce({
        text: "lung linh",
        language_code: "vi",
        language_probability: 0.98,
        words: null,
      })
      .mockResolvedValueOnce({
        text: "chăm chỉ",
        language_code: "vi",
        language_probability: 0.98,
        words: null,
      });
    const speechPlayer = makeMockSpeechPlayer();
    const onExit = vi.fn();

    render(
      <MagicWordQuestPanel
        adaptiveService={{
          createMagicWordQuest: createQuestMock,
          completeMagicWordQuest: completeQuestMock,
        }}
        autopilotEnabled={false}
        calmSound
        child={{
          ...childFixture,
          id: TEST_CHILD_ID,
          alias: "Bé Sao",
          grade: 2,
        }}
        difficultWordService={{
          evaluatePracticeWord: evaluatePracticeWordMock,
        }}
        focusWords={["lung linh"]}
        onExitToLobby={onExit}
        reducedMotion
        speechPlayer={speechPlayer}
        speechService={{ transcribe: transcribeMock }}
      />,
    );

    await screen.findByTestId("magic-word-quest-panel");
    expect(
      window.sessionStorage.getItem(
        getMagicQuestSessionStorageKey(TEST_CHILD_ID),
      ),
    ).not.toBeNull();

    // Round 1 ("lung linh", is_weak_target=true): tap wrong bubble first, then target, then speak
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Wrong}`));
    expect(screen.getByTestId("magic-blank-slot")).toHaveTextContent("___");

    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    expect(screen.getByTestId("magic-blank-slot")).toHaveTextContent(
      "lung linh",
    );

    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));

    await screen.findByTestId("magic-round-cleared");
    expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1);
    expect(evaluatePracticeWordMock.mock.calls[0]?.[1]).toMatchObject({
      normalized_word: "lung linh",
      display_text: "lung linh",
      context_phrase: quest.rounds[0]?.sentence_text,
      book_id: undefined,
    });
    await user.click(screen.getByTestId("magic-next-round-btn"));

    // Round 2 ("lung linh", 2nd contextual round of SAME weak word -> must use transcribe, NOT evaluatePracticeWord!)
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r2Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));

    await screen.findByTestId("magic-round-cleared");
    expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1);
    expect(transcribeMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByTestId("magic-next-round-btn"));

    // Round 3 ("chăm chỉ", is_weak_target=false confidence word -> must use transcribe, NOT evaluatePracticeWord!)
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r3Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));

    await screen.findByTestId("magic-round-cleared");
    expect(evaluatePracticeWordMock).toHaveBeenCalledTimes(1);
    expect(transcribeMock).toHaveBeenCalledTimes(2);
    await user.click(screen.getByTestId("magic-next-round-btn"));

    // Act 2: Glowing Scroll Finale + ephemeral purge + dissolve interpolation
    await screen.findByTestId("magic-finale-scroll");
    expect(
      window.sessionStorage.getItem(
        getMagicQuestSessionStorageKey(TEST_CHILD_ID),
      ),
    ).toBeNull();
    expect(completeQuestMock).toHaveBeenCalledTimes(1);
    expect(completeQuestMock.mock.calls[0]?.[1]).toMatchObject({
      quest_id: QUEST_ID,
      quest_exp: quest.quest_exp,
      quest_sig: quest.quest_sig,
      rounds_completed: 3,
      total_rounds: 3,
      tap_correct_count: 3,
      tap_mistake_count: 1,
      spoken_correct_count: 3,
      effort_rescued_count: 0,
      mic_mode: "VOICE",
      stars_earned: 3,
    });

    await user.click(screen.getByTestId("magic-dissolve-btn"));
    expect(screen.getByTestId("magic-dissolved-message")).toHaveTextContent(
      "Cuộn phép thuật đã bay về bầu trời sao — còn 2 chữ giỏi đã ở lại cùng Bé Sao rồi!",
    );
  });

  it("keeps separated competing sounds out of game rewards and word history", async () => {
    const user = userEvent.setup();
    shortWordMock.prepare.mockResolvedValueOnce(
      Object.assign(new Blob(["mixed"], { type: "audio/wav" }), {
        pcm16k: new Float32Array(8000).fill(0.05),
        competingAudio: true,
      }),
    );
    shortWordMock.warm.mockResolvedValue({ handled: true, text: "lung linh" });
    const evaluate = vi.fn(async () => buildPracticeAttempt("CORRECT"));
    const transcribe = vi.fn();
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        difficultWordService={{ evaluatePracticeWord: evaluate }}
        speechService={{ transcribe }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId("magic-choice-" + CHOICE_IDS.r1Target));
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await waitFor(() => expect(shortWordMock.prepare).toHaveBeenCalledOnce());
    expect(shortWordMock.warm).not.toHaveBeenCalled();
    expect(evaluate).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
    expect(screen.queryByTestId("magic-round-cleared")).not.toBeInTheDocument();
    expect(await screen.findByTestId("magic-speak-btn")).toBeEnabled();
  });

  it("uses conditioned on-device speech for weak words instead of requiring server STT", async () => {
    const user = userEvent.setup();
    const conditioned = new Blob(["conditioned-16khz-pcm"], {
      type: "audio/wav",
    });
    shortWordMock.prepare.mockResolvedValue(conditioned);
    shortWordMock.warm.mockResolvedValue({ handled: true, text: "lung linh" });
    const evaluate = vi.fn<
      NonNullable<DifficultWordService["evaluatePracticeWord"]>
    >(async (_childId, input) =>
      buildPracticeAttempt(
        input.browser_transcript === "lung linh" ? "CORRECT" : "NO_CLEAR_AUDIO",
        input.browser_transcript ?? "",
      ),
    );
    const transcribe = vi
      .fn()
      .mockRejectedValue(new Error("server STT unavailable"));
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        difficultWordService={{ evaluatePracticeWord: evaluate }}
        speechService={{ transcribe }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await waitFor(() => expect(evaluate).toHaveBeenCalledOnce());
    expect(evaluate.mock.calls[0][1]).toMatchObject({
      audio: null,
      ephemeralTranscript: true,
      browser_transcript: "lung linh",
      audio_quality_status: "BROWSER_WASM_VERIFIED",
    });
    expect(evaluate.mock.calls[0][1].browser_confidence).toBeUndefined();
    expect(shortWordMock.warm).toHaveBeenCalledWith(
      conditioned,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(transcribe).not.toHaveBeenCalled();
    await screen.findByTestId("magic-round-cleared");
  });

  it.each(["", "[tiếng nhạc]"])(
    "does not send empty/annotation-only on-device output as verified speech: %s",
    async (text) => {
      const user = userEvent.setup();
      shortWordMock.warm.mockResolvedValue({ handled: true, text });
      const evaluate =
        vi.fn<NonNullable<DifficultWordService["evaluatePracticeWord"]>>();
      render(
        <MagicWordQuestPanel
          child={{ ...childFixture, id: TEST_CHILD_ID }}
          adaptiveService={{
            createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
            completeMagicWordQuest: vi.fn(),
          }}
          difficultWordService={{ evaluatePracticeWord: evaluate }}
          speechPlayer={makeMockSpeechPlayer()}
          calmSound={false}
          reducedMotion
          autopilotEnabled={false}
          onExitToLobby={vi.fn()}
        />,
      );
      await screen.findByTestId("magic-word-quest-panel");
      await user.click(
        screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`),
      );
      await user.click(screen.getByTestId("magic-speak-btn"));
      await user.click(await screen.findByTestId("magic-stop-speak-btn"));
      await waitFor(() => expect(shortWordMock.warm).toHaveBeenCalledOnce());
      await waitFor(() =>
        expect(screen.getByTestId("magic-speak-btn")).toBeEnabled(),
      );
      expect(evaluate).not.toHaveBeenCalled();
      expect(
        screen.queryByTestId("magic-round-cleared"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByTestId("magic-phonics-hint"),
      ).not.toBeInTheDocument();
    },
  );

  it.each(["nắng", "nặng"])(
    "compares the actual isolated device word with Vietnamese tone intact: %s",
    async (spoken) => {
      const user = userEvent.setup();
      const quest = buildSampleQuest();
      const round = quest.rounds[0]!;
      round.target_word = round.normalized_word = "nắng";
      round.is_weak_target = false;
      round.sentence_text = "Bé đi dưới ánh nắng vàng.";
      shortWordMock.warm.mockResolvedValue({ handled: true, text: spoken });
      const transcribe = vi.fn();
      const evaluate = vi.fn();
      render(
        <MagicWordQuestPanel
          child={{ ...childFixture, id: TEST_CHILD_ID }}
          adaptiveService={{
            createMagicWordQuest: vi.fn(async () => quest),
            completeMagicWordQuest: vi.fn(),
          }}
          difficultWordService={{ evaluatePracticeWord: evaluate }}
          speechService={{ transcribe }}
          speechPlayer={makeMockSpeechPlayer()}
          calmSound={false}
          reducedMotion
          autopilotEnabled={false}
          onExitToLobby={vi.fn()}
        />,
      );
      await screen.findByTestId("magic-word-quest-panel");
      await user.click(
        screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`),
      );
      await user.click(screen.getByTestId("magic-speak-btn"));
      await user.click(await screen.findByTestId("magic-stop-speak-btn"));
      if (spoken === "nắng") {
        await screen.findByTestId("magic-round-cleared");
      } else {
        await waitFor(() =>
          expect(screen.getByTestId("magic-speak-btn")).toBeEnabled(),
        );
        expect(
          screen.queryByTestId("magic-round-cleared"),
        ).not.toBeInTheDocument();
      }
      expect(evaluate).not.toHaveBeenCalled();
      expect(transcribe).not.toHaveBeenCalled();
    },
  );

  it("accepts the child's short repetition after the sample cooldown instead of treating it as echo", async () => {
    const user = userEvent.setup();
    let now = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => now);
    const quest = buildSampleQuest();
    quest.rounds[0]!.is_weak_target = false;
    shortWordMock.warm.mockResolvedValue({ handled: true, text: "lung linh" });
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => quest),
          completeMagicWordQuest: vi.fn(),
        }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-listen-slow-btn"));
    now += 1000;
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await screen.findByTestId("magic-round-cleared");
  });

  it("does not persist late on-device speech after leaving the activity", async () => {
    const user = userEvent.setup();
    let resolveDecode!: (value: { handled: boolean; text: string }) => void;
    shortWordMock.warm.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveDecode = resolve;
        }),
    );
    const evaluate = vi.fn();
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        difficultWordService={{ evaluatePracticeWord: evaluate }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await waitFor(() => expect(shortWordMock.warm).toHaveBeenCalledOnce());
    const signal = shortWordMock.warm.mock.calls[0][1].signal;
    act(() => document.dispatchEvent(new Event("viread:android-background")));
    expect(signal.aborted).toBe(true);
    await act(async () => {
      resolveDecode({ handled: true, text: "lung linh" });
    });
    expect(evaluate).not.toHaveBeenCalled();
    expect(screen.queryByTestId("magic-round-cleared")).not.toBeInTheDocument();
  });

  it("shows microphone preparation and blocks competing samples until capture is ready", async () => {
    const user = userEvent.setup();
    let openMicrophone!: () => void;
    recorderMock.start.mockImplementation(
      () =>
        new Promise<void>((resolve) => {
          openMicrophone = resolve;
        }),
    );
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    expect(screen.getByTestId("magic-speak-btn")).toBeDisabled();
    expect(screen.getByTestId("magic-listen-slow-btn")).toBeDisabled();
    expect(screen.getByTestId("magic-listen-sentence-btn")).toBeDisabled();
    expect(
      screen.queryByTestId("magic-stop-speak-btn"),
    ).not.toBeInTheDocument();
    await act(async () => openMicrophone());
    expect(screen.getByTestId("magic-stop-speak-btn")).toBeEnabled();
  });

  it("preserves the full target token boundary when comparing generated activity speech", () => {
    expect(
      evaluateTranscriptAgainstTarget(
        "lung linh",
        "Đèn lung linh",
        "lung linhx",
      ),
    ).toBe("INCORRECT");
  });

  async function openQuestMic() {
    const evaluate = vi.fn<
      NonNullable<DifficultWordService["evaluatePracticeWord"]>
    >(async () => buildPracticeAttempt("CORRECT"));
    const player = makeMockSpeechPlayer();
    const props = {
      child: { ...childFixture, id: TEST_CHILD_ID },
      adaptiveService: {
        createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
        completeMagicWordQuest: vi.fn(),
      },
      difficultWordService: { evaluatePracticeWord: evaluate },
      speechPlayer: player,
      calmSound: true,
      reducedMotion: true,
      autopilotEnabled: false,
      onExitToLobby: vi.fn(),
    };
    const view = render(<MagicWordQuestPanel {...props} />);
    await screen.findByTestId("magic-word-quest-panel");
    fireEvent.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    return { props, view, player, evaluate };
  }

  it("clears the temporary quest without promising saved progress while completion is pending or fails", async () => {
    const { props } = await openQuestMic();
    const complete = props.adaptiveService.completeMagicWordQuest;
    let rejectCompletion: (error: Error) => void = () => undefined;
    complete.mockReturnValueOnce(
      new Promise<never>((_, reject) => {
        rejectCompletion = reject;
      }),
    );
    fireEvent.click(screen.getByTestId("magic-nomic-toggle"));
    for (let i = 0; i < 3; i++) {
      if (i > 0) {
        const choice = i === 1 ? CHOICE_IDS.r2Target : CHOICE_IDS.r3Target;
        fireEvent.click(screen.getByTestId(`magic-choice-${choice}`));
      }
      fireEvent.click(await screen.findByTestId("magic-fire-nomic-btn"));
      fireEvent.click(await screen.findByTestId("magic-next-round-btn"));
    }
    expect(complete).toHaveBeenCalledOnce();
    expect(
      window.sessionStorage.getItem(
        getMagicQuestSessionStorageKey(TEST_CHILD_ID),
      ),
    ).toBeNull();
    fireEvent.click(await screen.findByTestId("magic-dissolve-btn"));
    const card = screen.getByTestId("magic-dissolved-card");
    expect(card).not.toHaveTextContent(/giữ lại tiến bộ/i);
    await act(async () => rejectCompletion(new Error("offline")));
    expect(screen.getByTestId("magic-practice-notice")).toHaveTextContent(
      /chưa xác nhận/i,
    );
    expect(card).not.toHaveTextContent(/giữ lại tiến bộ/i);
    fireEvent.click(screen.getByTestId("magic-play-another-btn"));
    await screen.findByTestId("magic-word-quest-panel");
    expect(
      screen.queryByTestId("magic-practice-notice"),
    ).not.toBeInTheDocument();
  });

  it("shows what was heard and continues locally when weak-word scoring has no STT", async () => {
    allowFixtureSpeechUpload();
    const { evaluate } = await openQuestMic();
    evaluate.mockResolvedValueOnce({
      ...buildPracticeAttempt("NO_CLEAR_AUDIO"),
      spoken_transcript: null,
      assessment_status: "ENGINE_ERROR",
    });
    shortWordMock.warm
      .mockResolvedValueOnce({ handled: false, text: "" })
      .mockResolvedValue({ handled: true, text: "lung linh" });
    fireEvent.click(screen.getByTestId("magic-speak-btn"));
    fireEvent.click(await screen.findByTestId("magic-stop-speak-btn"));
    await screen.findByTestId("magic-round-cleared");
    expect(screen.getByTestId("magic-heard")).toHaveTextContent("lung linh");
    expect(screen.getByTestId("magic-practice-notice")).toHaveTextContent(
      /chưa xác nhận/i,
    );
    fireEvent.click(screen.getByTestId("magic-next-round-btn"));
    expect(screen.queryByTestId("magic-heard")).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r2Target}`));
    fireEvent.click(screen.getByTestId("magic-speak-btn"));
    fireEvent.click(await screen.findByTestId("magic-stop-speak-btn"));
    await screen.findByTestId("magic-round-cleared");
    expect(evaluate).toHaveBeenCalledOnce();
  });

  it("reuses only the same normalized focus list and stops live capture when the exercise changes", async () => {
    const { props, view } = await openQuestMic();
    const create = props.adaptiveService.createMagicWordQuest;
    await act(async () =>
      fireEvent.click(screen.getByTestId("magic-speak-btn")),
    );
    recorderMock.cancel.mockClear();
    view.rerender(
      <MagicWordQuestPanel {...props} focusWords={[" nắng   sớm "]} />,
    );
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
    expect(recorderMock.cancel).toHaveBeenCalled();
    expect(create).toHaveBeenLastCalledWith(
      TEST_CHILD_ID,
      expect.objectContaining({ focus_words: ["nắng sớm"] }),
      expect.any(AbortSignal),
    );
    view.rerender(<MagicWordQuestPanel {...props} focusWords={["nắng sớm"]} />);
    expect(create).toHaveBeenCalledTimes(2);
    view.unmount();
    render(<MagicWordQuestPanel {...props} focusWords={["chăm chỉ"]} />);
    await waitFor(() => expect(create).toHaveBeenCalledTimes(3));
  });

  it("evicts expired content while the game stays open and never reopens the microphone on its own", async () => {
    const { props, view } = await openQuestMic();
    view.unmount();
    window.sessionStorage.clear();
    vi.useFakeTimers();
    props.adaptiveService.createMagicWordQuest.mockResolvedValueOnce(
      buildSampleQuest({
        quest_exp: Math.floor(Date.now() / 1000) + 2,
      }),
    );
    await act(async () => {
      render(<MagicWordQuestPanel {...props} />);
    });
    fireEvent.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await act(async () =>
      fireEvent.click(screen.getByTestId("magic-speak-btn")),
    );
    expect(recorderMock.start).toHaveBeenCalledOnce();
    recorderMock.cancel.mockClear();
    await act(async () => vi.advanceTimersByTimeAsync(2500));
    expect(
      window.sessionStorage.getItem(
        getMagicQuestSessionStorageKey(TEST_CHILD_ID),
      ),
    ).toBeNull();
    expect(recorderMock.cancel).toHaveBeenCalled();
    expect(screen.getByTestId("magic-play-another-btn")).toBeEnabled();
    expect(recorderMock.start).toHaveBeenCalledOnce();
  });

  it("cycles through new exercises on replay without keeping old content", async () => {
    const { props, view } = await openQuestMic();
    view.unmount();
    window.sessionStorage.clear();
    const create = props.adaptiveService.createMagicWordQuest;
    create.mockClear();
    render(<MagicWordQuestPanel {...props} />);
    await screen.findByTestId("magic-word-quest-panel");
    fireEvent.click(screen.getByTestId("magic-nomic-toggle"));
    for (let i = 1; i <= 2; i++) {
      for (const id of [
        CHOICE_IDS.r1Target,
        CHOICE_IDS.r2Target,
        CHOICE_IDS.r3Target,
      ]) {
        fireEvent.click(await screen.findByTestId(`magic-choice-${id}`));
        fireEvent.click(await screen.findByTestId("magic-fire-nomic-btn"));
        fireEvent.click(await screen.findByTestId("magic-next-round-btn"));
      }
      fireEvent.click(await screen.findByTestId("magic-dissolve-btn"));
      expect(
        sessionStorage.getItem(getMagicQuestSessionStorageKey(TEST_CHILD_ID)),
      ).toBeNull();
      fireEvent.click(screen.getByTestId("magic-play-another-btn"));
      await screen.findByTestId("magic-word-quest-panel");
      expect(create).toHaveBeenLastCalledWith(
        TEST_CHILD_ID,
        expect.objectContaining({ refresh: true, replay_index: i }),
        expect.any(AbortSignal),
      );
    }
  });

  it("removes untouched session content at expiry after leaving the panel", async () => {
    const { props, view } = await openQuestMic();
    view.unmount();
    window.sessionStorage.clear();
    vi.useFakeTimers();
    props.adaptiveService.createMagicWordQuest.mockResolvedValueOnce(
      buildSampleQuest({ quest_exp: Math.floor(Date.now() / 1000) + 3 }),
    );
    const key = getMagicQuestSessionStorageKey(TEST_CHILD_ID);
    const game = render(<MagicWordQuestPanel {...props} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    game.unmount();
    expect(sessionStorage.getItem(key)).not.toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(3100));
    expect(sessionStorage.getItem(key)).toBeNull();
  });

  it("does not let an old session timer delete a newer story", async () => {
    const { props, view } = await openQuestMic();
    view.unmount();
    window.sessionStorage.clear();
    vi.useFakeTimers();
    props.adaptiveService.createMagicWordQuest.mockResolvedValueOnce(
      buildSampleQuest({ quest_exp: Math.floor(Date.now() / 1000) + 2 }),
    );
    const game = render(<MagicWordQuestPanel {...props} />);
    await act(async () => vi.advanceTimersByTimeAsync(0));
    game.unmount();
    const key = getMagicQuestSessionStorageKey(TEST_CHILD_ID);
    const newer = JSON.stringify(buildSampleQuest());
    sessionStorage.setItem(key, newer);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(sessionStorage.getItem(key)).toBe(newer);
  });

  it("cancels the countdown permanently when hands-free mode is switched off", async () => {
    const { props, view } = await openQuestMic();
    view.unmount();
    const panel = render(<MagicWordQuestPanel {...props} autopilotEnabled />);
    await screen.findByTestId("magic-word-quest-panel");
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await act(async () => vi.advanceTimersByTimeAsync(1300));
    panel.rerender(<MagicWordQuestPanel {...props} />);
    expect(
      screen.queryByTestId("magic-automic-countdown"),
    ).not.toBeInTheDocument();
    panel.rerender(<MagicWordQuestPanel {...props} autopilotEnabled />);
    await act(async () => vi.advanceTimersByTimeAsync(4000));
    expect(recorderMock.start).not.toHaveBeenCalled();
  });

  it("waits three real seconds and lets the child cancel automatic capture by listening to the word", async () => {
    const { props, view } = await openQuestMic();
    view.unmount();
    render(<MagicWordQuestPanel {...props} autopilotEnabled />);
    await screen.findByTestId("magic-word-quest-panel");
    vi.useFakeTimers();
    fireEvent.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await act(async () => vi.advanceTimersByTimeAsync(1800));
    expect(recorderMock.start).not.toHaveBeenCalled();
    await act(async () =>
      fireEvent.click(screen.getByTestId("magic-listen-slow-btn")),
    );
    await act(async () => vi.advanceTimersByTimeAsync(3500));
    expect(
      screen.queryByTestId("magic-automic-countdown"),
    ).not.toBeInTheDocument();
    expect(recorderMock.start).not.toHaveBeenCalled();
  });

  it("allows a pause between two syllables, shows live mic feedback and stops once after the final syllable", async () => {
    allowFixtureSpeechUpload();
    const { evaluate } = await openQuestMic();
    const snapshot = recorderMock.getQuality();
    // speechDurationMs is cumulative. RMS represents the current (quiet) frame.
    recorderMock.getQuality.mockReturnValue({ ...snapshot, rms: 0.001 });
    vi.useFakeTimers();
    await act(async () =>
      fireEvent.click(screen.getByTestId("magic-speak-btn")),
    );
    expect(screen.getByRole("meter")).toBeInTheDocument();
    await act(async () => vi.advanceTimersByTimeAsync(660));
    expect(recorderMock.stop).not.toHaveBeenCalled();
    recorderMock.getIsSpeaking.mockReturnValue(true);
    await act(async () => vi.advanceTimersByTimeAsync(360));
    recorderMock.getIsSpeaking.mockReturnValue(false);
    await act(async () => vi.advanceTimersByTimeAsync(1200));
    recorderMock.getQuality.mockReturnValue(snapshot);
    expect(recorderMock.stop).toHaveBeenCalledOnce();
    expect(evaluate).toHaveBeenCalledOnce();
    expect(recorderMock.start).toHaveBeenCalledWith(
      expect.objectContaining({ retainStream: false }),
    );
    expect(screen.getByTestId("magic-round-cleared")).toBeInTheDocument();
  });

  it("does not stop an active game when the player's state snapshot changes", async () => {
    const { props, view, player } = await openQuestMic();
    recorderMock.cancel.mockClear();
    vi.mocked(player.stop).mockClear();
    view.rerender(
      <MagicWordQuestPanel
        {...props}
        speechPlayer={{ ...player, state: "playing", isPlaying: true }}
      />,
    );
    expect(player.stop).not.toHaveBeenCalled();
    expect(recorderMock.cancel).not.toHaveBeenCalled();
  });

  it("cancels pending playback and the open microphone on a child change", async () => {
    const { props, view, player } = await openQuestMic();
    await act(async () =>
      fireEvent.click(screen.getByTestId("magic-speak-btn")),
    );
    recorderMock.cancel.mockClear();
    vi.mocked(player.stop).mockClear();
    view.rerender(
      <MagicWordQuestPanel
        {...props}
        child={{ ...props.child, id: "20000000-0000-4000-8000-000000000002" }}
      />,
    );
    expect(recorderMock.cancel).toHaveBeenCalledWith({ retainStream: false });
    expect(player.stop).toHaveBeenCalled();
    expect(
      window.sessionStorage.getItem(
        getMagicQuestSessionStorageKey(TEST_CHILD_ID),
      ),
    ).toBeNull();
  });

  it("uses Android native recognition exclusively and grades only a real final result", async () => {
    allowFixtureSpeechUpload();
    const sent: { action: string; requestId: string }[] = [];
    const port: ViReadNativeSpeechPort = {
      postMessage: (raw: string) => {
        sent.push(JSON.parse(raw));
      },
    };
    const { evaluate } = await openQuestMic();
    vi.stubGlobal("ViReadNativeSpeech", port);
    await act(async () =>
      fireEvent.click(screen.getByTestId("magic-speak-btn")),
    );
    const start = sent.find((entry) => entry.action === "startStt");
    expect(start).toBeDefined();
    expect(recorderMock.start).not.toHaveBeenCalled();
    const emit = (type: string, transcript = "") =>
      port.onmessage?.({
        data: JSON.stringify({ type, transcript, requestId: start!.requestId }),
      });
    act(() => {
      emit("stt_ready");
      emit("stt_partial", "lung");
    });
    expect(evaluate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("magic-stop-speak-btn"));
    expect(sent.some(({ action }) => action === "stopStt")).toBe(true);
    await act(async () => {
      emit("stt_final", "lung linh");
      emit("stt_end");
    });
    expect(evaluate).toHaveBeenCalledOnce();
    expect(evaluate.mock.calls[0][1]).toMatchObject({
      browser_transcript: "lung linh",
      audio_quality_status: "ANDROID_NATIVE_STT",
    });
    expect(evaluate.mock.calls[0][1].audio).toBeFalsy();
    expect(evaluate.mock.calls[0][1].browser_confidence).toBeUndefined();
    expect(screen.getByTestId("magic-round-cleared")).toBeInTheDocument();
  });

  it("does not reuse an assessment request after remounting the same cached activity", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const evaluate = vi
      .fn<NonNullable<DifficultWordService["evaluatePracticeWord"]>>()
      .mockResolvedValueOnce(buildPracticeAttempt("NO_CLEAR_AUDIO"))
      .mockResolvedValueOnce(buildPracticeAttempt("CORRECT"));
    const panel = (
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        difficultWordService={{ evaluatePracticeWord: evaluate }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />
    );
    let view = render(panel);
    for (let turn = 0; turn < 2; turn++) {
      await screen.findByTestId("magic-word-quest-panel");
      await user.click(
        screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`),
      );
      await user.click(screen.getByTestId("magic-speak-btn"));
      await user.click(await screen.findByTestId("magic-stop-speak-btn"));
      await waitFor(() => expect(evaluate).toHaveBeenCalledTimes(turn + 1));
      if (turn === 0) {
        view.unmount();
        view = render(panel);
      }
    }
    await screen.findByTestId("magic-round-cleared");
    expect(evaluate.mock.calls[0][1].request_id).not.toBe(
      evaluate.mock.calls[1][1].request_id,
    );
  });

  it("returns to retry after backgrounding an in-flight assessment and ignores its late result", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    let resolveAttempt!: (value: DifficultWordPracticeAttemptDTO) => void;
    const evaluate = vi.fn<
      NonNullable<DifficultWordService["evaluatePracticeWord"]>
    >(
      () =>
        new Promise((resolve) => {
          resolveAttempt = resolve;
        }),
    );
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        difficultWordService={{ evaluatePracticeWord: evaluate }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await waitFor(() => expect(evaluate).toHaveBeenCalledOnce());
    act(() => document.dispatchEvent(new Event("viread:android-background")));
    await waitFor(() =>
      expect(screen.getByTestId("magic-speak-btn")).toBeEnabled(),
    );
    await act(async () => {
      resolveAttempt(buildPracticeAttempt("CORRECT"));
    });
    expect(screen.queryByTestId("magic-round-cleared")).not.toBeInTheDocument();
  });

  it("does not reopen the microphone when backgrounded during post-TTS cooldown", async () => {
    const user = userEvent.setup();
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    const cooldownStart = Date.now();
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-listen-slow-btn"));
    vi.useFakeTimers();
    vi.setSystemTime(cooldownStart);
    fireEvent.click(screen.getByTestId("magic-speak-btn"));
    act(() => document.dispatchEvent(new Event("viread:android-background")));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(recorderMock.start).not.toHaveBeenCalled();
  });

  it("uses a fresh request identity for new audio after an unclear weak-word attempt", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const evaluate = vi
      .fn<NonNullable<DifficultWordService["evaluatePracticeWord"]>>()
      .mockResolvedValueOnce(buildPracticeAttempt("NO_CLEAR_AUDIO"))
      .mockResolvedValueOnce(buildPracticeAttempt("CORRECT"));
    render(
      <MagicWordQuestPanel
        child={{ ...childFixture, id: TEST_CHILD_ID }}
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => buildSampleQuest()),
          completeMagicWordQuest: vi.fn(),
        }}
        difficultWordService={{ evaluatePracticeWord: evaluate }}
        speechPlayer={makeMockSpeechPlayer()}
        calmSound={false}
        reducedMotion
        autopilotEnabled={false}
        onExitToLobby={vi.fn()}
      />,
    );
    await screen.findByTestId("magic-word-quest-panel");
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    for (let i = 0; i < 2; i++) {
      await user.click(await screen.findByTestId("magic-speak-btn"));
      await user.click(await screen.findByTestId("magic-stop-speak-btn"));
      await waitFor(() => expect(evaluate).toHaveBeenCalledTimes(i + 1));
    }
    await screen.findByTestId("magic-round-cleared");
    expect(evaluate.mock.calls[0][1].request_id).not.toBe(
      evaluate.mock.calls[1][1].request_id,
    );
  });

  it("handles 0-strike NO_CLEAR_AUDIO, Strike-2 PhonicsLessonCard, Strike-3 Owl Effort Star, and 1-star floor", async () => {
    allowFixtureSpeechUpload();
    const user = userEvent.setup();
    const singleTargetQuest = buildSampleQuest({
      child_grade: 1,
      source_kind: "STARTER_FALLBACK",
      rounds: buildSampleQuest().rounds.map((r) => ({
        ...r,
        is_weak_target: false,
      })),
    });
    const completeQuestMock = vi.fn<
      AdaptiveLearningService["completeMagicWordQuest"]
    >(async (_childId, payload) => ({
      quest_id: singleTargetQuest.quest_id,
      child_id: TEST_CHILD_ID,
      recorded_evidence_skills: ["sentence_cloze", "phonics_decoding"],
      already_recorded: false,
      stars_earned: payload.stars_earned,
      ephemeral_cleared: true,
    }));
    const evaluatePracticeWordMock = vi.fn();
    const transcribeMock = vi
      .fn()
      // 1) Silence -> 0 strikes
      .mockResolvedValueOnce({
        text: "",
        language_code: "vi",
        language_probability: 0,
        words: null,
      })
      // 2) Strike 1 -> slow 0.88x model
      .mockResolvedValueOnce({
        text: "bông hoa",
        language_code: "vi",
        language_probability: 0.95,
        words: null,
      })
      // 3) Strike 2 -> PhonicsLessonCard
      .mockResolvedValueOnce({
        text: "bông hoa",
        language_code: "vi",
        language_probability: 0.95,
        words: null,
      })
      // 4) Strike 3 -> Owl Assist Effort Star unlocked
      .mockResolvedValueOnce({
        text: "bông hoa",
        language_code: "vi",
        language_probability: 0.95,
        words: null,
      });

    const speechPlayer = makeMockSpeechPlayer();

    render(
      <MagicWordQuestPanel
        adaptiveService={{
          createMagicWordQuest: vi.fn(async () => singleTargetQuest),
          completeMagicWordQuest: completeQuestMock,
        }}
        autopilotEnabled={false}
        calmSound
        child={{ ...childFixture, id: TEST_CHILD_ID, alias: "Bé An", grade: 1 }}
        difficultWordService={{
          evaluatePracticeWord: evaluatePracticeWordMock,
        }}
        onExitToLobby={vi.fn()}
        reducedMotion
        speechPlayer={speechPlayer}
        speechService={{ transcribe: transcribeMock }}
      />,
    );

    await screen.findByTestId("magic-word-quest-panel");
    expect(screen.getByTestId("magic-starter-badge")).toBeInTheDocument();

    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));

    // Attempt 0: Empty audio -> 0 strikes consumed
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await waitFor(() =>
      expect(screen.getByTestId("magic-status-message")).toHaveTextContent(
        /Không mất lượt/i,
      ),
    );
    expect(screen.queryByTestId("phonics-lesson-card")).not.toBeInTheDocument();

    // Strike 1: Plays slow 0.88x model with ephemeral: true
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    await waitFor(() => {
      expect(speechPlayer.playMock).toHaveBeenCalledWith(
        "lung linh",
        expect.objectContaining({
          ephemeral: true,
          wordSample: true,
          speedScale: 0.88,
        }),
      );
    });

    // Strike 2: Renders PhonicsLessonCard and plays phonics with ephemeral: true
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    expect(
      await screen.findByTestId("phonics-lesson-card"),
    ).toBeInTheDocument();
    expect(speechPlayer.playPhonicsMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ ephemeral: true }),
    );

    // Strike 3: Unlocks Owl Rescue Effort Star
    await user.click(screen.getByTestId("magic-speak-btn"));
    await user.click(await screen.findByTestId("magic-stop-speak-btn"));
    const rescueBtn = await screen.findByTestId("magic-owl-rescue-btn");
    await user.click(rescueBtn);
    await screen.findByTestId("magic-round-cleared");
    await user.click(screen.getByTestId("magic-next-round-btn"));

    // Switch to No-Mic Fallback for Rounds 2 & 3, with deliberate tap mistakes to hit 1-star floor
    await user.click(screen.getByTestId("magic-nomic-toggle"));
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r2Wrong}`));
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r2Wrong}`));
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r2Wrong}`));
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r2Target}`));
    await user.click(await screen.findByTestId("magic-fire-nomic-btn"));
    await user.click(await screen.findByTestId("magic-next-round-btn"));

    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r3Target}`));
    await user.click(await screen.findByTestId("magic-fire-nomic-btn"));
    await user.click(await screen.findByTestId("magic-next-round-btn"));

    // STARTER_FALLBACK never touches DifficultWordPracticeAttempt
    expect(evaluatePracticeWordMock).not.toHaveBeenCalled();

    await screen.findByTestId("magic-finale-scroll");
    expect(screen.getByTestId("magic-effort-badge")).toBeInTheDocument();
    expect(completeQuestMock.mock.calls[0]?.[1]).toMatchObject({
      effort_rescued_count: 1,
      used_phonics_hint: true,
      mic_mode: "NO_MIC_FALLBACK",
      stars_earned: 1,
    });
  });

  it("purges expired quest_exp on mount, switches to NO_MIC_FALLBACK on mic permission denial, and purges sessionStorage on exit", async () => {
    const user = userEvent.setup();
    const expiredQuest = buildSampleQuest({
      quest_exp: Math.floor(Date.now() / 1000) - 30,
    });
    const storageKey = getMagicQuestSessionStorageKey(TEST_CHILD_ID);
    window.sessionStorage.setItem(storageKey, JSON.stringify(expiredQuest));

    const freshQuest = buildSampleQuest();
    const createQuestMock = vi.fn<
      AdaptiveLearningService["createMagicWordQuest"]
    >(async () => freshQuest);
    const onExit = vi.fn();

    const deniedErr = new Error("Permission denied");
    deniedErr.name = "NotAllowedError";
    recorderMock.start.mockRejectedValueOnce(deniedErr);

    render(
      <MagicWordQuestPanel
        adaptiveService={{
          createMagicWordQuest: createQuestMock,
          completeMagicWordQuest: vi.fn(),
        }}
        autopilotEnabled={false}
        calmSound={false}
        child={{
          ...childFixture,
          id: TEST_CHILD_ID,
          alias: "Bé Mây",
          grade: 2,
        }}
        onExitToLobby={onExit}
        reducedMotion
        speechPlayer={makeMockSpeechPlayer()}
      />,
    );

    expect(
      await screen.findByTestId("magic-expired-banner"),
    ).toBeInTheDocument();
    expect(createQuestMock).toHaveBeenCalledWith(
      TEST_CHILD_ID,
      expect.objectContaining({ refresh: true }),
      expect.anything(),
    );

    // Tap correct bubble, attempt mic -> denied -> auto-switches to NO_MIC_FALLBACK
    await user.click(screen.getByTestId(`magic-choice-${CHOICE_IDS.r1Target}`));
    await user.click(screen.getByTestId("magic-speak-btn"));
    expect(
      await screen.findByTestId("magic-mic-fallback-banner"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("magic-fire-nomic-btn")).toBeInTheDocument();

    // Exit purges sessionStorage immediately
    await user.click(screen.getByTestId("magic-exit-btn"));
    expect(window.sessionStorage.getItem(storageKey)).toBeNull();
    expect(onExit).toHaveBeenCalledTimes(1);
  });
});
