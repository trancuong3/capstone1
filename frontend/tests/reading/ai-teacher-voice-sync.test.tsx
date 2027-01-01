import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
import { AiTeacherVoiceSection } from "@/components/dashboard/ai-teacher-voice-section";
import { DashboardScreen } from "@/components/dashboard/dashboard-screen";
import { MemoryGameScreen } from "@/components/entertainment/memory-game/memory-game-screen";
import { SentenceShooterScreen } from "@/components/entertainment/sentence-shooter/sentence-shooter-screen";
import { AppServicesContext } from "@/components/providers/app-services-provider";
import {
  AppStoreContext,
  AppStoreProvider,
} from "@/components/providers/app-store-provider";
import { ReadingVoiceSettings } from "@/components/reading/reading-voice-settings";
import { ComprehensionQuestion } from "@/components/reading/comprehension-question";
import { SessionComplete } from "@/components/reading/session-complete";
import { DifficultWordPracticePanel } from "@/components/reports/difficult-word-practice-panel";
import { DifficultWordsScreen } from "@/components/reports/difficult-words-screen";
import { createSpeechService } from "@/lib/api/speech-service";
import { BrowserWasmTtsClient } from "@/lib/reading/browser-wasm-tts";
import {
  detectBrowserWasmTtsSupport,
  resetBrowserWasmTtsForTests,
} from "@/lib/reading/browser-wasm-tts";
import {
  applyGlobalTeacherVoiceSelection,
  flushPendingTeacherVoicePersists,
  getActiveSessionVoiceLock,
  getEffectiveTeacherPersona,
  getEffectiveVoiceId,
  getVoicePolicyPreferences,
  hasPendingSessionVoiceSwitch,
  hydrateTeacherVoiceFromChildProfile,
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  setSpeechUploadParent,
  setVoicePolicyPreferences,
  STATIC_LOCAL_VOICES,
} from "@/lib/reading/session-voice-lock";
import { adaptTextToTeacherPersona } from "@/lib/reading/voice-persona";
import {
  fetchVoiceEngineHealth,
  getVoiceEngineHealthForRouting,
  getVoiceEngineStatus,
  mapLocalVoiceToGoogleBackup,
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import { resetVoicePreloaderForTests } from "@/lib/reading/voice-preloader";
import {
  getSpeechPreferences,
  resetSpeechPreferencesCache,
} from "@/lib/reading/speech-preferences";
import { TtsPlayback } from "@/lib/reading/tts-playback";
import { installDeviceTtsFixture } from "./device-tts-fixture";
import type { ChildProfileDTO } from "@/types/child";
import type { MemoryGameService } from "@/lib/api/memory-game-service";
import type { SpeechService } from "@/lib/api/speech-service";
import type { VoiceStudioService } from "@/lib/api/voice-studio-service";

const { pushMock, replaceMock, searchParamsMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
  searchParamsMock: new URLSearchParams(),
}));

const {
  listVoicesMock,
  updateSessionVoiceLockMock,
  speechPlayerPlayMock,
  speechPlayerStopMock,
} = vi.hoisted(() => ({
  listVoicesMock: vi.fn(),
  updateSessionVoiceLockMock: vi.fn(),
  speechPlayerPlayMock: vi.fn(),
  speechPlayerStopMock: vi.fn(),
}));

const {
  getDashboardSummaryMock,
  updateVoicePreferencesMock,
  profileServiceMock,
} = vi.hoisted(() => {
  const getDashboardSummary = vi.fn();
  return {
    getDashboardSummaryMock: getDashboardSummary,
    updateVoicePreferencesMock: vi.fn(),
    profileServiceMock: { getDashboardSummary },
  };
});

const { routerMock, speechPlayerMock } = vi.hoisted(() => ({
  routerMock: { push: vi.fn(), replace: vi.fn(), refresh: vi.fn() },
  speechPlayerMock: {
    isPlaying: false,
    isPaused: false,
    state: "idle",
    fallbackNotice: null,
    play: vi.fn(),
    playPhonicsLesson: vi.fn(),
    playWithWordTimings: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    stop: vi.fn(),
  },
}));

vi.mock("next/navigation", () => ({
  usePathname: () => "/difficult-words",
  useRouter: () => ({
    ...routerMock,
    push: pushMock,
    replace: replaceMock,
  }),
  useSearchParams: () => searchParamsMock,
}));

vi.mock("@/hooks/use-profile-service", () => ({
  useProfileService: () => profileServiceMock,
}));

vi.mock("@/lib/api/voice-studio-service", () => ({
  createVoiceStudioService: () => ({
    listVoices: listVoicesMock,
    updateSessionVoiceLock: updateSessionVoiceLockMock,
    synthesizeTimed: vi.fn(),
  }),
}));

vi.mock("@/hooks/use-speech-player", () => ({
  useSpeechPlayer: () => ({
    ...speechPlayerMock,
    play: speechPlayerPlayMock,
    stop: speechPlayerStopMock,
  }),
}));

vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: "fake-test-jwt-token",
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            user: { id: "00000000-0000-4000-8000-000000000001" },
          },
        },
        error: null,
      }),
    },
  }),
}));

const CHILD_1: ChildProfileDTO = {
  id: "11111111-1111-4111-8111-111111111111",
  parent_id: "00000000-0000-4000-8000-000000000001",
  alias: "Bé Dơ",
  grade: 2,
  settings: {},
  created_at: "2026-11-01T00:00:00Z",
};

const CHILD_2: ChildProfileDTO = {
  id: "22222222-2222-4222-8222-222222222222",
  parent_id: "00000000-0000-4000-8000-000000000001",
  alias: "Bé An",
  grade: 3,
  settings: {
    voice_preferences: {
      voice_id: "local_south_thai_son",
      gender: "male",
      region: "south",
      speed: 1.0,
      updated_at: 1_900_000_000_000,
    },
  },
  created_at: "2026-11-02T00:00:00Z",
};

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
  setSpeechUploadParent("fixture-parent");
  pushMock.mockReset();
  replaceMock.mockReset();
  speechPlayerPlayMock.mockReset().mockResolvedValue(undefined);
  speechPlayerStopMock.mockReset();
  updateSessionVoiceLockMock.mockReset().mockResolvedValue(undefined);
  listVoicesMock.mockReset().mockResolvedValue({
    voices: [...STATIC_LOCAL_VOICES],
    default_voice_id: "local_north_truc_ly",
    local_worker_ready: true,
    google_tts_available: false,
  });
  updateVoicePreferencesMock
    .mockReset()
    .mockImplementation(async (childId, payload) => ({
      ...(childId === CHILD_2.id ? CHILD_2 : CHILD_1),
      settings: { voice_preferences: payload },
    }));
  getDashboardSummaryMock.mockReset().mockResolvedValue({
    profile: {
      id: "00000000-0000-4000-8000-000000000001",
      display_name: "Ba mẹ",
      role: "parent",
      created_at: "2026-11-01T00:00:00Z",
      email: "parent@example.com",
      contact_phone: null,
      pending_email: null,
      email_verified: null,
      contact_info_status: "not_configured",
      children: [],
    },
    children: [CHILD_1, CHILD_2],
    latest_sessions_by_child: {},
    source: "dashboard-summary",
  });
});

afterEach(() => {
  cleanup();
  resetVoiceEngineStatus();
  resetBrowserWasmTtsForTests();
  resetVoicePreloaderForTests();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const TEST_AUTH_RUNTIME = {
  session: {
    user: { id: "00000000-0000-4000-8000-000000000001" },
  },
  initialUserId: "00000000-0000-4000-8000-000000000001",
  loading: false,
} as unknown as React.ContextType<typeof AuthRuntimeContext>;

function renderDashboard() {
  const services = {
    childService: {
      list: vi.fn().mockResolvedValue([CHILD_1, CHILD_2]),
      create: vi.fn(),
      get: vi.fn().mockResolvedValue(CHILD_1),
      update: vi.fn(),
      updateVoicePreferences: updateVoicePreferencesMock,
      uploadAvatar: vi.fn(),
      removeAvatar: vi.fn(),
      delete: vi.fn(),
    },
  } as unknown as React.ContextType<typeof AppServicesContext>;

  return render(
    <AuthRuntimeContext.Provider value={TEST_AUTH_RUNTIME}>
      <AppServicesContext.Provider value={services}>
        <AppStoreProvider>
          <DashboardScreen />
        </AppStoreProvider>
      </AppServicesContext.Provider>
    </AuthRuntimeContext.Provider>,
  );
}

describe("AI Teacher Voice Selection & 100% System-Wide Synchronization", () => {
  it("keeps Cô giáo AI / Thầy giáo AI in parent tools after the reading desk, preserves region on gender switch, preserves gender on region switch, previews personalized greeting, and hydrates per child", async () => {
    const user = userEvent.setup();
    renderDashboard();

    await screen.findByText("Bé An");
    expect(screen.queryByTestId("ai-teacher-voice-section")).toBeNull();
    await user.click(screen.getByText("Giọng đọc cho bé"));
    const voiceSection = await screen.findByTestId("ai-teacher-voice-section");
    expect(voiceSection).toBeInTheDocument();

    const desk = screen.getByTestId("family-reading-desk");
    const familyTools = screen.getByRole("region", {
      name: "Công cụ cho ba mẹ",
    });
    expect(familyTools).toContainElement(voiceSection);
    expect(
      desk.compareDocumentPosition(familyTools) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    // Switch region to South while Female is active -> Cô Thục Đoan
    await user.click(screen.getByTestId("teacher-region-south"));
    expect(getEffectiveVoiceId()).toBe("local_south_thuc_doan");
    expect(getEffectiveTeacherPersona().gender).toBe("female");

    // Switch Female -> Male: MUST stay in Miền Nam (Thầy Thái Sơn), NOT reset to North!
    await user.click(screen.getByTestId("teacher-card-male"));
    expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
    expect(getEffectiveTeacherPersona().gender).toBe("male");
    expect(getEffectiveTeacherPersona().title).toBe("Thầy giáo AI");

    // Switch region South -> Central while Male is active: MUST stay Male (Thầy Quang Sơn)
    // and auto-play the precomputed COACHING greeting immediately!
    speechPlayerPlayMock.mockClear();
    await user.click(screen.getByTestId("teacher-region-central"));
    expect(getEffectiveVoiceId()).toBe("local_central_quang_son");
    expect(getEffectiveTeacherPersona().gender).toBe("male");
    expect(speechPlayerPlayMock).toHaveBeenCalledWith(
      "Chào con, hôm nay thầy trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
      expect.objectContaining({
        coaching: true,
        cacheScope: "COACHING",
        bypassSessionLock: true,
        utteranceKind: "voice_preview",
      }),
    );

    // Clicking the already-selected Thầy giáo AI card replays the male greeting!
    speechPlayerPlayMock.mockClear();
    await user.click(screen.getByTestId("teacher-card-male"));
    expect(speechPlayerPlayMock).toHaveBeenCalledWith(
      "Chào con, hôm nay thầy trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
      expect.objectContaining({
        coaching: true,
        cacheScope: "COACHING",
        bypassSessionLock: true,
      }),
    );

    // Preview button also speaks the allowlisted male greeting with COACHING cacheScope
    speechPlayerPlayMock.mockClear();
    await user.click(screen.getByTestId("teacher-voice-preview-btn"));
    expect(speechPlayerPlayMock).toHaveBeenCalledWith(
      "Chào con, hôm nay thầy trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
      expect.objectContaining({
        coaching: true,
        cacheScope: "COACHING",
        bypassSessionLock: true,
      }),
    );

    // Select CHILD_2 (who has saved Thầy Thái Sơn · Miền Nam) -> hydrates automatically!
    await user.click(screen.getByText("Bé An"));
    await waitFor(() => {
      expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
      expect(getSpeechPreferences().speed).toBe(1.0);
    });
    expect(screen.getByTestId("teacher-voice-child-badge")).toHaveTextContent(
      "Bé An",
    );

    // Changing voice while CHILD_2 is selected persists to backend PATCH endpoint
    await user.click(screen.getByTestId("teacher-region-north"));
    await waitFor(() => {
      expect(updateVoicePreferencesMock).toHaveBeenCalledWith(
        CHILD_2.id,
        expect.objectContaining({
          voice_id: "local_north_thien_minh",
          gender: "male",
          region: "north",
        }),
      );
    });
  });

  it("resuming an older female-locked session honors a newer male selection from Dashboard", () => {
    // 1. Old session locked with female voice at an earlier timestamp
    window.sessionStorage.setItem(
      "viread.session-voice-lock.v1.old-session-123",
      JSON.stringify({
        sessionId: "old-session-123",
        provider: "local",
        voiceId: "local_north_truc_ly",
        gender: "female",
        region: "north",
        modelVersion: "vieneu-v3-turbo-onnx-fp32-3.8.5",
        speed: 0.9,
        lockedAt: "2026-11-20T08:00:00.000Z",
      }),
    );

    // 2. Parent switches to Thầy giáo AI on Dashboard
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_south_thai_son",
      gender: "male",
      region: "south",
      speed: 0.95,
    });

    // 3. Resuming old session MUST lock to Thầy Thái Sơn (male), NEVER old female voice
    const resumedLock = lockSessionVoice("old-session-123");
    expect(resumedLock.voiceId).toBe("local_south_thai_son");
    expect(resumedLock.gender).toBe("male");
    expect(getEffectiveTeacherPersona().title).toBe("Thầy giáo AI");
  });

  it("ReadingVoiceSettings supports 1-tap Cô/Thầy switch and preserves gender when changing region tabs", async () => {
    const user = userEvent.setup();
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });

    render(
      <ReadingVoiceSettings onPreview={vi.fn()} onStopPreview={vi.fn()} />,
    );

    await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
    expect(
      await screen.findByTestId("voice-modal-teacher-male"),
    ).toHaveAttribute("aria-pressed", "true");

    // Switch region tab to Miền Nam while Male is active -> MUST pick Thầy Thái Sơn (male), NOT Cô Thục Đoan!
    await user.click(screen.getByRole("button", { name: "Miền Nam" }));
    await waitFor(() => {
      expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
      expect(getEffectiveTeacherPersona().gender).toBe("male");
    });

    // 1-tap switch to Cô giáo AI inside modal -> switches globally to Cô Thục Đoan (Miền Nam)
    await user.click(screen.getByTestId("voice-modal-teacher-female"));
    await waitFor(() => {
      expect(getEffectiveVoiceId()).toBe("local_south_thuc_doan");
      expect(getEffectiveTeacherPersona().gender).toBe("female");
    });
  });

  it("MemoryGameScreen NEVER calls window.speechSynthesis.speak directly and adapts prompts + sends teacher_gender='male'", async () => {
    const user = userEvent.setup();
    const rawSpeakSpy = vi.fn();
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speak: rawSpeakSpy,
        cancel: vi.fn(),
        getVoices: () => [],
      },
    });
    vi.stubGlobal(
      "SpeechSynthesisUtterance",
      class FakeUtterance {
        text: string;
        constructor(t: string) {
          this.text = t;
        }
      },
    );

    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });

    const submitAttemptMock = vi.fn();
    const mockMemoryService: MemoryGameService = {
      getThemes: vi.fn().mockResolvedValue({
        themes: [
          {
            theme_key: "sunny_garden",
            name_vi: "Khu vườn nắng",
            description_vi: "Quan sát khu vườn",
            badge_vi: "Dễ",
            accent_hex: "#087467",
            sprite_count: 4,
            sample_items_vi: ["chú mèo"],
          },
        ],
        timer_options: [
          {
            mode: "30S",
            seconds: 30,
            label_vi: "30 giây",
            recommended_for_vi: "Lớp 2",
          },
        ],
        grade_recommendations: [],
        total_sprites: 4,
      }),
      createSession: vi.fn().mockResolvedValue({
        id: "33333333-3333-4333-8333-333333333333",
        child_id: CHILD_1.id,
        child_grade: 2,
        theme_key: "sunny_garden",
        theme_name_vi: "Khu vườn nắng",
        difficulty_level: 2,
        scene_seed: 42,
        timer_mode: "UNLIMITED",
        timer_seconds: null,
        recall_mode: "FREE_RECALL",
        status: "OBSERVING",
        hints_used: 0,
        peek_count: 0,
        best_factual_score: 0,
        best_creative_score: 0,
        stars: 0,
        attempts_count: 0,
        scene_spec: {
          schema_version: "v4.0",
          theme_key: "sunny_garden",
          theme_name_vi: "Khu vườn nắng",
          child_grade: 2,
          difficulty_level: 2,
          scene_seed: 42,
          canvas_width: 800,
          canvas_height: 500,
          backdrop: {
            theme_key: "sunny_garden",
            sky_top_hex: "#dff6ff",
            sky_bottom_hex: "#f7fbff",
            horizon_hex: "#b2e3d0",
            ground_hex: "#8fd4a9",
            accent_hex: "#087467",
            mood_vi: "Sáng tươi",
          },
          objects: [
            {
              id: "obj-1",
              sprite_key: "cat",
              name_vi: "chú mèo",
              category_vi: "động vật",
              aliases_vi: ["mèo"],
              color_vi: "vàng",
              color_hex: "#f59e0b",
              color_stroke_hex: "#b45309",
              color_light_hex: "#fef3c7",
              shape_cue: "circle",
              count: 1,
              position_zone: "giữa",
              bbox: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
              action_vi: "đang chơi",
              hint_tiers: {
                tier_1: "Cô gợi ý có một bạn mèo.",
                tier_2: "Bạn mèo màu vàng.",
                tier_3: "Có 1 chú mèo màu vàng ở giữa.",
              },
              is_focus_word: false,
            },
          ],
          observation_tips_vi: ["Cô mời bé quan sát kỹ bức tranh nhé!"],
          guided_questions_vi: ["Cô hỏi bé thấy con vật nào?"],
          creative_prompt_vi: "Cô mời bé kể tiếp câu chuyện nhé!",
          matched_focus_words: [],
        },
        attempts: [],
        created_at: "2026-11-22T00:00:00Z",
        updated_at: "2026-11-22T00:00:00Z",
      }),
      listSessions: vi.fn().mockResolvedValue([]),
      getSession: vi.fn(),
      requestHint: vi.fn(),
      recordPeek: vi.fn(),
      submitAttempt: submitAttemptMock,
    };

    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    window.localStorage.setItem("viread.selected-child-id.v1", CHILD_1.id);

    render(
      <AuthRuntimeContext.Provider value={TEST_AUTH_RUNTIME}>
        <AppServicesContext.Provider value={services}>
          <AppStoreContext.Provider
            value={{
              selectedChildId: CHILD_1.id,
              validatedSelectedChild: CHILD_1,
              selectChild: vi.fn(),
              clearSelectedChild: vi.fn(),
              setValidatedSelectedChild: vi.fn(),
            }}
          >
            <MemoryGameScreen service={mockMemoryService} />
          </AppStoreContext.Provider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    const startBtn = await screen.findByTestId("start-memory-game-btn");
    await user.click(startBtn);

    // Observation tips adapt "Cô mời bé..." -> "Thầy mời bé..."
    expect(
      await screen.findByText(/Thầy mời bé quan sát kỹ bức tranh nhé!/),
    ).toBeInTheDocument();

    // Move to recall stage and trigger spoken prompt via Listen Guide button
    const recallReadyBtn = await screen.findByTestId("finish-observe-btn");
    await user.click(recallReadyBtn);

    const listenBtn = await screen.findByRole("button", {
      name: /Nghe hướng dẫn/i,
    });
    await user.click(listenBtn);

    // MUST route through speechPlayer.play (single source of truth, respecting session lock) and NEVER raw window.speechSynthesis.speak
    expect(speechPlayerPlayMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        utteranceKind: "game_prompt",
      }),
    );
    expect(speechPlayerPlayMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.not.objectContaining({
        bypassSessionLock: true,
      }),
    );
    expect(rawSpeakSpy).not.toHaveBeenCalled();

    // Even when speechPlayer.play rejects (e.g. 503 under local_only), MemoryGameScreen MUST NOT call raw window.speechSynthesis.speak directly
    speechPlayerPlayMock.mockRejectedValueOnce(
      new Error("503 LOCAL_TTS_UNAVAILABLE"),
    );
    await user.click(listenBtn);
    expect(rawSpeakSpy).not.toHaveBeenCalled();

    // Submit recall text -> verify teacher_gender: "male" is sent
    submitAttemptMock.mockResolvedValue({
      attempt: {
        id: "44444444-4444-4444-8444-444444444444",
        session_id: "33333333-3333-4333-8333-333333333333",
        attempt_number: 1,
        stage: "RECALL",
        input_mode: "TEXT",
        response_text: "Có một chú mèo vàng ở giữa",
        factual_score: 90,
        creative_score: 0,
        stars: 3,
        evaluation: {
          stage: "RECALL",
          factual_score: 90,
          creative_score: 0,
          stars: 3,
          matched_facts: [
            {
              object_id: "obj-1",
              sprite_key: "cat",
              name_vi: "chú mèo",
              color_vi: "vàng",
              count: 1,
              position_zone: "giữa",
              matched_attributes: ["object", "color", "count", "position"],
              detail_vi: "Bé nhớ đúng chú mèo màu vàng ở giữa!",
              bbox: { x: 0.4, y: 0.4, w: 0.2, h: 0.2 },
            },
          ],
          missed_facts: [],
          creative_highlights: [],
          story_anchors: [],
          praise_message_vi: "Cô khen bé có trí nhớ rất tốt!",
          story_praise_vi: "",
          next_tip_vi: "",
          creative_followup_vi: "Cô muốn bé nói lại lời khen tự do!",
          support_summary_vi: "Cô nghe giọng đọc của bé rất rõ!",
          used_focus_words: [],
          ai_provider: "deterministic-v4",
        },
        ai_provider: "deterministic-v4",
        created_at: "2026-11-22T00:01:00Z",
      },
      session: await mockMemoryService.createSession({ child_id: CHILD_1.id }),
    });

    const textarea = await screen.findByTestId("recall-textarea");
    await user.type(textarea, "Có một chú mèo vàng ở giữa");
    const submitBtn = screen.getByTestId("submit-recall-btn");
    await user.click(submitBtn);

    await waitFor(() => {
      expect(submitAttemptMock).toHaveBeenCalledWith(
        "33333333-3333-4333-8333-333333333333",
        expect.objectContaining({
          stage: "RECALL",
          input_mode: "TEXT",
          response_text: "Có một chú mèo vàng ở giữa",
          teacher_gender: "male",
        }),
      );
    });
    // Assessed content and server score survive; old freeform praise and
    // unsupported acoustic/support claims do not. The scene-owned prompt still
    // adapts the actual teacher self-reference from Cô to Thầy.
    expect(
      await screen.findByText("Bé nhớ rất đúng (1): chú mèo.", { exact: true }),
    ).toBeInTheDocument();
    expect(screen.getByTestId("factual-score-card")).toHaveTextContent(
      "90/100",
    );
    expect(
      screen.queryByText(/(?:Cô|Thầy) khen bé có trí nhớ rất tốt!/),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText(/giọng đọc của bé rất rõ/),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/lời khen tự do/)).not.toBeInTheDocument();
    expect(
      screen.getByText(/Thầy mời bé kể tiếp câu chuyện nhé!/),
    ).toBeInTheDocument();
    await user.click(screen.getByTestId("go-creative-stage-btn"));
    expect(
      await screen.findByText(/Thầy mời bé kể tiếp câu chuyện nhé!/),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /^Nghe câu hỏi$/u }));
    expect(speechPlayerPlayMock).toHaveBeenCalledWith(
      expect.stringContaining("Thầy mời bé kể tiếp câu chuyện nhé!"),
      expect.objectContaining({ utteranceKind: "game_prompt" }),
    );
    expect(rawSpeakSpy).not.toHaveBeenCalled();
  });

  it("TtsPlayback skips female precomputed catalog MP3 when Male AI Teacher is selected and synthesizes exact male voice", async () => {
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });

    const synthesizeMock = vi
      .fn()
      .mockResolvedValue(
        new Blob([new Uint8Array([1, 2, 3, 4])], { type: "audio/mpeg" }),
      );
    const fakeSpeechService = {
      synthesize: synthesizeMock,
      synthesizePhonics: vi.fn(),
      transcribe: vi.fn(),
    } as unknown as SpeechService;
    const fakeVoiceStudio = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    } as unknown as VoiceStudioService;

    const fetchSpy = vi.spyOn(globalThis, "fetch");

    // Minimal Audio mock so TtsPlayback completes cleanly in jsdom
    class MockAudio {
      src = "";
      preload = "";
      playbackRate = 1;
      duration = 0.5;
      currentTime = 0;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      addEventListener(evt: string, cb: () => void) {
        if (evt === "ended") this.onended = cb;
      }
      removeEventListener() {}
      pause() {}
      play() {
        queueMicrotask(() => this.onended?.());
        return Promise.resolve();
      }
    }
    vi.stubGlobal("Audio", MockAudio);
    vi.stubGlobal(
      "URL",
      Object.assign(URL, {
        createObjectURL: vi.fn(() => "blob:mock-male-tts"),
        revokeObjectURL: vi.fn(),
      }),
    );

    const playback = new TtsPlayback(fakeSpeechService, fakeVoiceStudio);
    await playback.play("Con mèo trèo cây cau", {
      precomputedAudioUrl: "https://cdn.example.test/female-truc-ly.mp3",
      precomputedVoiceId: "local_north_truc_ly",
    });

    // MUST NOT fetch the female precomputed MP3!
    expect(fetchSpy).not.toHaveBeenCalledWith(
      "https://cdn.example.test/female-truc-ly.mp3",
      expect.anything(),
    );
    // MUST call synthesize with exact Male voiceId!
    expect(synthesizeMock).toHaveBeenCalledWith(
      "Con mèo trèo cây cau",
      expect.objectContaining({
        voiceId: "local_north_thien_minh",
      }),
    );
  });

  it("adaptTextToTeacherPersona preserves quoted book words and non-teacher phrases while adapting teacher pronouns", () => {
    expect(
      adaptTextToTeacherPersona(
        'Con nghe cô đọc từ “cô giáo” và "cô" nhé.',
        "male",
      ),
    ).toBe('Con nghe thầy đọc từ “cô giáo” và "cô" nhé.');

    expect(
      adaptTextToTeacherPersona(
        "Cô khen bé đã kể về cô bé và cô tiên trong bức tranh!",
        "male",
      ),
    ).toBe("Thầy khen bé đã kể về cô bé và cô tiên trong bức tranh!");
  });

  it("restores Child A's saved Male voice after switching to Child B (changing to Female) and back to Child A, and maps Google fallback to Male", () => {
    hydrateTeacherVoiceFromChildProfile(CHILD_2);
    expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
    expect(mapLocalVoiceToGoogleBackup(getEffectiveVoiceId(), "south")).toBe(
      "google_vi_vn_wavenet_b",
    );

    // Switch to CHILD_1 (no saved preferences) and change voice to Female
    hydrateTeacherVoiceFromChildProfile(CHILD_1);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_truc_ly",
      gender: "female",
      region: "north",
      childId: CHILD_1.id,
    });
    expect(getEffectiveVoiceId()).toBe("local_north_truc_ly");

    // Switch back to CHILD_2 -> MUST restore CHILD_2's saved Male voice!
    hydrateTeacherVoiceFromChildProfile(CHILD_2);
    expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
    expect(getEffectiveTeacherPersona().gender).toBe("male");
  });

  it("picture-description timeout error adapts to Thầy giáo AI when male persona is active", async () => {
    const apiClient = await import("@/lib/api/api-client");
    const { createPictureDescriptionService } =
      await import("@/lib/api/picture-description-service");
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });

    vi.useFakeTimers();
    const requestApiSpy = vi
      .spyOn(apiClient, "requestApi")
      .mockImplementation(() => new Promise(() => {}));
    try {
      const service = createPictureDescriptionService();
      const pending = service.getCatalog(CHILD_1.id).catch((err) => err);
      await vi.advanceTimersByTimeAsync(21_000);
      const error = (await pending) as Error & { status?: number };
      expect(error).toBeInstanceOf(Error);
      expect(error.status).toBe(504);
      expect(error.message).toContain("Thầy giáo AI");
      expect(error.message).not.toContain("Cô giáo AI");
    } finally {
      requestApiSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it("resets sibling voice leak when switching to a child without saved voice_preferences, and preserves newer local selection across reload", async () => {
    const { resetSpeechPreferencesCache } =
      await import("@/lib/reading/speech-preferences");
    // CHILD_2 has saved male south voice
    hydrateTeacherVoiceFromChildProfile(CHILD_2);
    expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
    expect(getEffectiveTeacherPersona().gender).toBe("male");

    // Switching directly to CHILD_1 (empty settings: {}) MUST NOT leak CHILD_2's male voice!
    hydrateTeacherVoiceFromChildProfile(CHILD_1);
    expect(getEffectiveVoiceId()).toBe("local_north_truc_ly");
    expect(getEffectiveTeacherPersona().gender).toBe("female");

    // Simulate a newer local choice for CHILD_2 followed by a page reload (in-memory cache cleared)
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
      updatedAt: 9_999_999_999_999,
      childId: CHILD_2.id,
    });
    resetSpeechPreferencesCache();

    // Hydrating stale server snapshot (updated_at: 1700000000000) must keep newer local choice!
    hydrateTeacherVoiceFromChildProfile(CHILD_2);
    expect(getEffectiveVoiceId()).toBe("local_north_thien_minh");
  });

  it("fetchVoiceEngineHealth preserves elevenlabs readiness and updateVoicePreferences clears user query cache", async () => {
    const { fetchVoiceEngineHealth, resetVoiceEngineStatus } =
      await import("@/lib/reading/voice-engine-status");
    const { createChildService } = await import("@/lib/api/child-service");
    const { readUserCacheWithStale, writeUserCache } =
      await import("@/lib/cache/user-query-cache");

    resetVoiceEngineStatus();
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.endsWith("/voice/status")) {
          return new Response(
            JSON.stringify({
              default_mode: "local_only",
              default_voice_id: "local_north_truc_ly",
              local: {
                configured: false,
                available: false,
                stt_ready: false,
                tts_ready: false,
                error_code: "LOCAL_VOICE_UNCONFIGURED",
              },
              google: {
                stt_configured: false,
                tts_configured: false,
                stt_cooldown: false,
                tts_cooldown: false,
              },
              elevenlabs: {
                configured: true,
                stt_configured: true,
                tts_configured: true,
                male_tts_configured: false,
                stt_cooldown: false,
                tts_cooldown: false,
                model_id: "eleven_flash_v2_5",
                voice_id: "cgSgspJ2msm6clMCkdW9",
              },
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(JSON.stringify(CHILD_2), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      });

    try {
      const health = await fetchVoiceEngineHealth();
      expect(health?.elevenlabs?.configured).toBe(true);
      expect(health?.elevenlabs?.tts_configured).toBe(true);
      expect(health?.elevenlabs?.male_tts_configured).toBe(false);

      writeUserCache("parent-1", "children", [CHILD_1]);
      expect(readUserCacheWithStale("parent-1", "children")).not.toBeNull();
      await createChildService().updateVoicePreferences?.(CHILD_2.id, {
        voice_id: "local_south_thai_son",
        gender: "male",
        region: "south",
        speed: 1.0,
      });
      expect(readUserCacheWithStale("parent-1", "children")).toBeNull();
    } finally {
      fetchSpy.mockRestore();
      resetVoiceEngineStatus();
      vi.unstubAllEnvs();
    }
  });

  it("does not abort active audio playback when background child hydration resolves with the already-playing voice", async () => {
    const { subscribeSpeechPreferences } =
      await import("@/lib/reading/speech-preferences");
    const { subscribeVoicePolicyPreferences } =
      await import("@/lib/reading/session-voice-lock");

    // Initial selection is default female north (local_north_truc_ly, speed 0.9)
    const prefsListener = vi.fn();
    const policyListener = vi.fn();
    const unsubPrefs = subscribeSpeechPreferences(prefsListener);
    const unsubPolicy = subscribeVoicePolicyPreferences(policyListener);

    try {
      // Background DashboardSummary arrives with same voice (and even without updated_at)
      hydrateTeacherVoiceFromChildProfile({
        ...CHILD_1,
        settings: {
          voice_preferences: {
            voice_id: "local_north_truc_ly",
            gender: "female",
            region: "north",
            speed: 0.9,
          },
        },
      });
      // Must NOT fire preference/policy listeners (which trigger TtsPlayback.stop() mid-greeting)!
      expect(prefsListener).not.toHaveBeenCalled();
      expect(policyListener).not.toHaveBeenCalled();
    } finally {
      unsubPrefs();
      unsubPolicy();
    }
  });

  it("retries the newest Dashboard voice after an offline save instead of treating the failed request as saved", async () => {
    const user = userEvent.setup();
    const updateVoicePreferences = vi
      .fn()
      .mockRejectedValue(Object.assign(new Error("Offline"), { status: 503 }));
    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;
    const onUpdated = vi.fn();
    render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection
          selectedChild={CHILD_1}
          onChildSettingsUpdated={onUpdated}
        />
      </AppServicesContext.Provider>,
    );
    await user.click(screen.getByTestId("teacher-card-male"));
    await waitFor(() => expect(updateVoicePreferences).toHaveBeenCalledOnce());
    const retry = vi.fn().mockResolvedValue(undefined);
    expect(await flushPendingTeacherVoicePersists(retry)).toBe(1);
    expect(retry).toHaveBeenCalledExactlyOnceWith(
      CHILD_1.id,
      expect.objectContaining({ gender: "male" }),
    );
    expect(onUpdated).not.toHaveBeenCalled();
    expect(await flushPendingTeacherVoicePersists(retry)).toBe(0);
  });

  it("uses the voice returned by the server even when the Dashboard picker closed before the reply", async () => {
    const user = userEvent.setup();
    let resolve!: (child: ChildProfileDTO) => void;
    const response = new Promise<ChildProfileDTO>((done) => {
      resolve = done;
    });
    const save = vi.fn<
      (id: string, payload: { updated_at: number }) => Promise<ChildProfileDTO>
    >(() => response);
    const onUpdated = vi.fn();
    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: save,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;
    const panel = render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection
          selectedChild={CHILD_1}
          onChildSettingsUpdated={onUpdated}
        />
      </AppServicesContext.Provider>,
    );
    await user.click(screen.getByTestId("teacher-card-male"));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    expect(save.mock.calls[0][0]).toBe(CHILD_1.id);
    expect(getEffectiveTeacherPersona().gender).toBe("male");
    panel.unmount();
    resolve({
      ...CHILD_1,
      settings: {
        voice_preferences: {
          voice_id: "local_central_ngoc_tran",
          gender: "female",
          region: "central",
          speed: 0.9,
          updated_at: save.mock.calls[0][1].updated_at + 1,
        },
      },
    });
    await waitFor(() =>
      expect(getEffectiveVoiceId()).toBe("local_central_ngoc_tran"),
    );
    expect(onUpdated).not.toHaveBeenCalled();
    hydrateTeacherVoiceFromChildProfile(CHILD_2);
    hydrateTeacherVoiceFromChildProfile(CHILD_1, { force: true });
    expect(getEffectiveVoiceId()).toBe("local_central_ngoc_tran");
  });

  it("ignores out-of-order PATCH responses on rapid persona clicks and keeps newer local selection even on force re-hydration", async () => {
    const user = userEvent.setup();
    let resolveFirstPatch!: (value: ChildProfileDTO) => void;
    let callCount = 0;
    const updateVoicePrefsMock = vi.fn().mockImplementation((_id, payload) => {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<ChildProfileDTO>((resolve) => {
          resolveFirstPatch = () =>
            resolve({
              ...CHILD_1,
              settings: { voice_preferences: payload },
            });
        });
      }
      return Promise.resolve({
        ...CHILD_1,
        settings: { voice_preferences: payload },
      });
    });

    const onUpdated = vi.fn();
    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: updateVoicePrefsMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection
          selectedChild={CHILD_1}
          onChildSettingsUpdated={onUpdated}
        />
      </AppServicesContext.Provider>,
    );

    // Click #1 (Thầy giáo AI) -> slow in-flight PATCH #1
    await user.click(screen.getByTestId("teacher-card-male"));
    // Click #2 (Cô giáo AI) -> fast PATCH #2
    await user.click(screen.getByTestId("teacher-card-female"));

    await waitFor(() => expect(onUpdated).toHaveBeenCalledTimes(1));
    expect(getEffectiveTeacherPersona().gender).toBe("female");

    // Late resolution of stale PATCH #1 (male) MUST be ignored!
    resolveFirstPatch(CHILD_1);
    await new Promise((r) => setTimeout(r, 20));
    expect(onUpdated).toHaveBeenCalledTimes(1);
    expect(getEffectiveTeacherPersona().gender).toBe("female");

    // Even `{ force: true }` re-hydration with an older server snapshot for the SAME child must NOT revert!
    hydrateTeacherVoiceFromChildProfile(
      {
        ...CHILD_1,
        settings: {
          voice_preferences: {
            voice_id: "local_north_thien_minh",
            gender: "male",
            region: "north",
            speed: 0.9,
            updated_at: 1_000,
          },
        },
      },
      { force: true },
    );
    expect(getEffectiveTeacherPersona().gender).toBe("female");
  });

  it("preserves explicit male persona for ElevenLabs/custom voice IDs, isolates sibling speed, and clears voice state on actor switch", async () => {
    const {
      getSpeechPreferences,
      resetSpeechPreferencesCache,
      setSpeechPreferences,
    } = await import("@/lib/reading/speech-preferences");
    const {
      getActiveSessionVoiceLock,
      lockSessionVoice,
      resetTeacherVoiceForActorSwitch,
    } = await import("@/lib/reading/session-voice-lock");

    // Opaque ElevenLabs male voice ID (does not contain "thien_minh"/"_male")
    applyGlobalTeacherVoiceSelection({
      voiceId: "JBFqnCBsd6RMkjVDRZzb",
      gender: "male",
      region: "north",
      speed: 1.15,
      childId: CHILD_1.id,
    });
    expect(getEffectiveTeacherPersona().gender).toBe("male");
    expect(getEffectiveTeacherPersona().title).toBe("Thầy giáo AI");

    // Speed-only update and reload must keep male persona
    setSpeechPreferences({ speed: 1.2 });
    resetSpeechPreferencesCache();
    expect(getEffectiveTeacherPersona().gender).toBe("male");
    expect(getSpeechPreferences().speed).toBe(1.2);

    // Switching to sibling CHILD_2 whose legacy voice_preferences omits `speed` must NOT leak 1.2!
    hydrateTeacherVoiceFromChildProfile({
      ...CHILD_2,
      settings: {
        voice_preferences: {
          voice_id: "local_north_truc_ly",
          gender: "female",
          region: "north",
        },
      },
    });
    expect(getSpeechPreferences().speed).toBe(0.9);
    expect(getEffectiveTeacherPersona().gender).toBe("female");

    // Lock a session and then simulate account sign-out / actor switch
    lockSessionVoice("session-actor-test", {
      voiceId: "local_south_thai_son",
      speed: 1.1,
    });
    expect(getActiveSessionVoiceLock()?.voiceId).toBe("local_south_thai_son");

    resetTeacherVoiceForActorSwitch();
    expect(getSpeechPreferences()).toEqual({ voiceId: null, speed: 0.9 });
    expect(getEffectiveTeacherPersona().gender).toBe("female");
    expect(getActiveSessionVoiceLock()).toBeNull();
  });

  it("Dashboard AiTeacherVoiceSection surfaces local_worker_ready=false hint, toggles Chỉ máy này vs Máy này + Dự phòng trực tuyến, and resets Google voice safely when returning to local_only", async () => {
    const user = userEvent.setup();
    listVoicesMock.mockResolvedValue({
      voices: [...STATIC_LOCAL_VOICES],
      default_voice_id: "local_north_truc_ly",
      local_worker_ready: false,
      google_tts_available: false,
    });

    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: updateVoicePreferencesMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection selectedChild={CHILD_1} />
      </AppServicesContext.Provider>,
    );

    // Default mode is local_only ("Chỉ máy này") and offline worker hint is shown
    expect(screen.getByTestId("teacher-policy-local-only")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      await screen.findByTestId("teacher-voice-worker-offline-hint"),
    ).toBeInTheDocument();

    // Enable "Máy này + Dự phòng trực tuyến" directly from /dashboard
    listVoicesMock.mockResolvedValue({
      voices: [
        ...STATIC_LOCAL_VOICES,
        {
          voice_id: "google_vi_vn_neural2_d",
          name: "Google Nam Miền Bắc",
          provider: "google",
          region: "north",
          region_label: "Miền Bắc",
          model_version: "google-cloud-tts-v1",
          gender: "male",
        },
      ],
      default_voice_id: "local_north_truc_ly",
      local_worker_ready: false,
      google_tts_available: true,
    });
    await user.click(screen.getByTestId("teacher-policy-online-backup"));

    expect(getVoicePolicyPreferences()).toMatchObject({
      providerMode: "local_with_google_fallback",
      allowGoogleSttFallback: true,
      allowGoogleTtsFallback: true,
    });
    expect(screen.getByTestId("teacher-policy-online-backup")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(
      screen.queryByTestId("teacher-voice-worker-offline-hint"),
    ).not.toBeInTheDocument();

    // Select male persona then pick Google male backup voice, then switch back to "Chỉ máy này"
    await user.click(screen.getByTestId("teacher-card-male"));
    const googleVoiceBtn = await screen.findByTestId(
      "teacher-voice-option-google_vi_vn_neural2_d",
    );
    await user.click(googleVoiceBtn);
    expect(getEffectiveVoiceId()).toBe("google_vi_vn_neural2_d");

    await user.click(screen.getByTestId("teacher-policy-local-only"));
    expect(getVoicePolicyPreferences()).toMatchObject({
      providerMode: "local_only",
      allowGoogleSttFallback: false,
      allowGoogleTtsFallback: false,
    });
    // Must reset cleanly to local voice of the SAME male gender & north region (never strand google_*)
    expect(getEffectiveVoiceId()).toBe("local_north_thien_minh");
    expect(getEffectiveTeacherPersona().gender).toBe("male");
  });

  it("SessionComplete speaks precomputed COACHING completion prompt without bypassing session lock when difficult words exist, and stays silent when none exist", async () => {
    vi.stubGlobal("AudioContext", class FakeAudioCtx {});

    const { unmount } = render(
      <SessionComplete
        booksHref="/books"
        bookId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        child={CHILD_1}
        sessionId="cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        summary={{
          duration_minutes: 4,
          pages_explored: 2,
          practiced_words: 5,
          correct_words: ["con", "mèo"],
          mispronounced_words: [],
          skipped_words: [],
        }}
      />,
    );
    expect(speechPlayerPlayMock).not.toHaveBeenCalled();
    unmount();

    render(
      <SessionComplete
        booksHref="/books"
        bookId="bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb"
        child={CHILD_1}
        sessionId="cccccccc-cccc-4ccc-8ccc-cccccccccccc"
        summary={{
          duration_minutes: 4,
          pages_explored: 2,
          practiced_words: 5,
          correct_words: ["con"],
          mispronounced_words: ["mốt"],
          skipped_words: [],
        }}
      />,
    );

    await waitFor(() => {
      expect(speechPlayerPlayMock).toHaveBeenCalledWith(
        "Cô khen con chăm chỉ! Mình ôn lại từng từ một nào!",
        {
          coaching: true,
          cacheScope: "COACHING",
        },
      );
    });
  });

  it.each([false, true])(
    "SentenceShooterScreen respects book privacy and the voice lock during round and result playback (private: %s)",
    checkShooterVoice,
  );

  async function checkShooterVoice(isPrivateBook: boolean) {
    const user = userEvent.setup();
    const bookId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const cacheScope = isPrivateBook ? "PRIVATE" : "CATALOG";
    const shooterBook = {
      id: bookId,
      name: "Hai mươi mốt bông hoa",
      title: "Hai mươi mốt bông hoa",
      author: "ViRead",
      min_grade: 1,
      max_grade: 3,
      available_rounds: 3,
      visibility_scope: isPrivateBook ? "PARENT_PRIVATE" : "CATALOG",
    };
    const sessionId = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
    const roundId = "ffffffff-ffff-4fff-8fff-ffffffffffff";
    const tok1 = "12121212-1212-4212-8212-121212121212";

    const shooterService = {
      listBooks: vi.fn().mockResolvedValue([shooterBook]),
      createSession: vi.fn().mockResolvedValue({
        session_id: sessionId,
        book: shooterBook,
        difficulty: "easy",
        total_rounds: 3,
        completed_rounds: 0,
        total_stars: 0,
        round: {
          round_id: roundId,
          round_number: 1,
          token_count: 1,
          tokens: [{ id: tok1, text: "Hoa." }],
        },
      }),
      shoot: vi
        .fn()
        .mockResolvedValueOnce({
          is_correct: true,
          correct_count: 1,
          token_count: 1,
          mistakes_total: 0,
          completed_rounds: 1,
          total_stars: 3,
          round_completed: true,
          session_completed: false,
          next_expected_position: 1,
          stars_awarded: 3,
          completed_sentence: "Hoa.",
          next_round: {
            round_id: "abababab-abab-4bab-8bab-abababababab",
            round_number: 2,
            token_count: 1,
            tokens: [{ id: tok1, text: "Hoa." }],
          },
          message: "Giỏi lắm!",
        })
        .mockResolvedValueOnce({
          is_correct: true,
          correct_count: 1,
          token_count: 1,
          mistakes_total: 0,
          completed_rounds: 3,
          total_stars: 9,
          round_completed: true,
          session_completed: true,
          next_expected_position: 1,
          stars_awarded: 3,
          completed_sentence: "Hoa.",
          next_round: null,
          message: "Hoàn thành!",
        }),
      nextRound: vi.fn().mockResolvedValue({
        session_id: sessionId,
        completed_rounds: 1,
        total_rounds: 3,
        total_stars: 3,
        round: {
          round_id: "abababab-abab-4bab-8bab-abababababab",
          round_number: 2,
          token_count: 1,
          tokens: [{ id: tok1, text: "Hoa." }],
        },
      }),
      hint: vi.fn(),
      result: vi.fn().mockResolvedValue({
        session_id: sessionId,
        book: shooterBook,
        difficulty: "easy",
        status: "COMPLETED",
        total_rounds: 3,
        completed_rounds: 3,
        correct_count: 2,
        mistakes_total: 0,
        hint_count: 0,
        total_stars: 9,
        duration_seconds: 15,
        started_at: "2026-11-28T00:00:00Z",
        completed_at: "2026-11-28T00:00:15Z",
      }),
      abandon: vi.fn(),
    };

    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
      },
      sentenceShooterService: shooterService,
    } as unknown as React.ContextType<typeof AppServicesContext>;

    window.localStorage.setItem("viread.selected-child-id.v1", CHILD_1.id);

    render(
      <AuthRuntimeContext.Provider value={TEST_AUTH_RUNTIME}>
        <AppServicesContext.Provider value={services}>
          <AppStoreContext.Provider
            value={{
              selectedChildId: CHILD_1.id,
              validatedSelectedChild: CHILD_1,
              selectChild: vi.fn(),
              clearSelectedChild: vi.fn(),
              setValidatedSelectedChild: vi.fn(),
            }}
          >
            <SentenceShooterScreen initialBookId={bookId} />
          </AppStoreContext.Provider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    const startBtn = await screen.findByRole("button", {
      name: /Bắt đầu chơi/i,
    });
    await waitFor(() => expect(startBtn).toBeEnabled());
    await user.click(startBtn);

    // Complete Round 1 -> click "Nghe lại câu hoàn chỉnh"
    const tokenBtn = await screen.findByRole("button", { name: "Hoa." });
    await user.click(tokenBtn);
    const replayRoundBtn = await screen.findByRole("button", {
      name: /Nghe lại câu hoàn chỉnh/i,
    });
    speechPlayerPlayMock.mockClear();
    await user.click(replayRoundBtn);
    expect(speechPlayerPlayMock).toHaveBeenCalledWith("Hoa.", {
      bookId,
      isPrivateBook,
      cacheScope,
      utteranceKind: "game_sample",
    });

    // Advance & complete game -> click "Đọc câu mẫu" on Result screen
    await user.click(screen.getByRole("button", { name: /Câu tiếp theo/i }));
    await user.click(await screen.findByRole("button", { name: "Hoa." }));
    const resultReadBtn = await screen.findByRole("button", {
      name: /Đọc câu mẫu/i,
    });
    speechPlayerPlayMock.mockClear();
    await user.click(resultReadBtn);
    expect(speechPlayerPlayMock).toHaveBeenCalledWith("Hoa.", {
      bookId,
      isPrivateBook,
      cacheScope,
      utteranceKind: "game_sample",
    });
  }

  it("DifficultWordPracticePanel and TtsPlayback/SpeechService never attach stale reading session_id or synthetic practice_* session_id", async () => {
    const user = userEvent.setup();
    const { createSpeechService } = await import("@/lib/api/speech-service");
    const setCacheContextSpy = vi.fn();
    const playPhonicsMock = vi.fn().mockResolvedValue(undefined);
    speechPlayerMock.playPhonicsLesson = playPhonicsMock;
    (
      speechPlayerMock as unknown as {
        setCacheContext?: typeof setCacheContextSpy;
      }
    ).setCacheContext = setCacheContextSpy;

    // Simulate a lingering in-memory activeSessionId from an earlier reading session
    lockSessionVoice("stale-reading-session-999", {
      voiceId: "local_north_truc_ly",
    });
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });

    const reportServicesMod = await import("@/hooks/use-report-services");
    const reportSpy = vi
      .spyOn(reportServicesMod, "useReportServices")
      .mockReturnValue({
        difficultWordService: {
          getPracticeHistory: vi.fn().mockResolvedValue({
            storage_ready: true,
            items: [],
          }),
          evaluatePracticeWord: vi.fn(),
        },
      } as unknown as ReturnType<typeof reportServicesMod.useReportServices>);

    let unmountPanel: (() => void) | null = null;
    try {
      const bookId = "abababab-abab-4bab-8bab-abababababab";
      const { unmount } = render(
        <DifficultWordPracticePanel
          child={CHILD_1}
          onClose={vi.fn()}
          onProgressSaved={vi.fn()}
          onSelectWord={vi.fn()}
          word={{
            normalized_word: "mốt",
            display_text: "mốt",
            difficulty_score: 3,
            omission_count: 0,
            repetition_count: 0,
            long_pause_count: 0,
            read_example_count: 0,
            session_count: 1,
            mispronunciation_count: 1,
            last_seen_at: "2026-11-28T00:00:00Z",
            practice_status: "NOT_PRACTICED",
            evidence_word_ids: ["33333333-3333-4333-8333-333333333333"],
            sources: [
              {
                book_id: bookId,
                visibility_scope: "PUBLIC_CATALOG",
                last_seen_at: "2026-11-28T00:00:00Z",
              },
            ],
          }}
          words={[]}
        />,
      );
      unmountPanel = unmount;

      expect(setCacheContextSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          bookId,
        }),
      );
      expect(setCacheContextSpy).toHaveBeenCalledWith(
        expect.not.objectContaining({
          bypassSessionLock: true,
        }),
      );

      // Click "Nghe từ" -> respects active/global session lock without bypassSessionLock: true
      speechPlayerPlayMock.mockClear();
      await user.click(screen.getByRole("button", { name: /Nghe từ/i }));
      expect(speechPlayerPlayMock).toHaveBeenCalledWith(
        "mốt",
        expect.objectContaining({
          wordSample: true,
        }),
      );
      expect(speechPlayerPlayMock).toHaveBeenCalledWith(
        "mốt",
        expect.not.objectContaining({
          bypassSessionLock: true,
        }),
      );

      // Click "Nghe đánh vần" -> respects active/global session lock without bypassSessionLock: true
      await user.click(screen.getByRole("button", { name: /Nghe đánh vần/i }));
      expect(playPhonicsMock).toHaveBeenCalledWith(
        expect.anything(),
        expect.not.objectContaining({
          bypassSessionLock: true,
        }),
      );

      // Verify TtsPlayback + createSpeechService() with practice_* active lock and defaultCacheContext.bypassSessionLock=true NEVER sends session_id to /voice/text-to-speech!
      vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
      const postedBodies: Record<string, unknown>[] = [];
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(async (_url, init) => {
          if (init?.body && typeof init.body === "string") {
            postedBodies.push(JSON.parse(init.body) as Record<string, unknown>);
          }
          return new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { "Content-Type": "audio/mpeg" },
          });
        });

      class QuickAudio {
        src = "";
        playbackRate = 1;
        duration = 0.2;
        currentTime = 0;
        onended: (() => void) | null = null;
        addEventListener(evt: string, cb: () => void) {
          if (evt === "ended") this.onended = cb;
        }
        removeEventListener() {}
        pause() {}
        play() {
          queueMicrotask(() => this.onended?.());
          return Promise.resolve();
        }
      }
      vi.stubGlobal("Audio", QuickAudio);
      vi.stubGlobal(
        "URL",
        Object.assign(URL, {
          createObjectURL: vi.fn(() => "blob:practice-tts"),
          revokeObjectURL: vi.fn(),
        }),
      );

      const realSpeech = createSpeechService();
      const player = new TtsPlayback(realSpeech, {
        listVoices: vi.fn(),
        synthesizeTimed: vi.fn(),
      } as unknown as VoiceStudioService);
      player.setCacheContext({
        bookId,
        isPrivateBook: false,
        bypassSessionLock: true,
      });

      await player.play("Con đọc từ trên màn hình nhé.", {
        coaching: true,
        isPrivateBook: false,
        cacheScope: "COACHING",
      });
      expect(postedBodies).toHaveLength(1);
      expect(postedBodies[0]).not.toHaveProperty("session_id");
      expect(postedBodies[0]).toMatchObject({
        voice_id: "local_north_thien_minh",
        cache_scope: "COACHING",
      });

      // Also verify ReadingVoiceSettings "Nghe thử" inside DifficultWordPracticePanel (even on a private book) uses COACHING + voice_preview
      speechPlayerPlayMock.mockClear();
      await user.click(screen.getByRole("button", { name: /Giọng đọc/i }));
      const previewBtn = await screen.findByRole("button", {
        name: /Nghe thử/i,
      });
      await user.click(previewBtn);
      expect(speechPlayerPlayMock).toHaveBeenCalledWith(
        expect.stringContaining("Hai mươi mốt bông hoa"),
        {
          coaching: true,
          cacheScope: "COACHING",
          isPrivateBook: false,
          bypassSessionLock: true,
          utteranceKind: "voice_preview",
        },
      );

      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    } finally {
      unmountPanel?.();
      delete (speechPlayerMock as { setCacheContext?: unknown })
        .setCacheContext;
      reportSpy.mockRestore();
    }
  });

  it("SessionComplete does NOT self-abort completion prompt when speechPlayer reference updates mid-playback, and stops only on unmount", async () => {
    vi.stubGlobal("AudioContext", class FakeAudioCtx {});
    speechPlayerStopMock.mockClear();

    const props = {
      booksHref: "/books",
      bookId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
      child: CHILD_1,
      sessionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      summary: {
        duration_minutes: 4,
        pages_explored: 2,
        practiced_words: 5,
        correct_words: ["con"],
        mispronounced_words: ["mốt"],
        skipped_words: [],
      },
    };

    const { rerender, unmount } = render(<SessionComplete {...props} />);
    await waitFor(() => expect(speechPlayerPlayMock).toHaveBeenCalledTimes(1));
    expect(speechPlayerStopMock).not.toHaveBeenCalled();

    // Simulate useSpeechPlayer() returning a new object reference on state: "idle" -> "loading" -> "playing"
    speechPlayerMock.state = "loading";
    speechPlayerMock.isPlaying = true;
    rerender(<SessionComplete {...props} />);
    speechPlayerMock.state = "playing";
    rerender(<SessionComplete {...props} />);

    expect(speechPlayerStopMock).not.toHaveBeenCalled();
    expect(speechPlayerPlayMock).toHaveBeenCalledTimes(1);

    unmount();
    expect(speechPlayerStopMock).toHaveBeenCalledTimes(1);
    speechPlayerMock.state = "idle";
    speechPlayerMock.isPlaying = false;
  });

  it("AiTeacherVoiceSection surfaces worker-offline hint under local_only even when ElevenLabs is configured on backend or stale voiceHealth was cached", async () => {
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: true,
        available: true,
        stt_ready: true,
        tts_ready: true,
      },
      google: {
        stt_configured: true,
        tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
      },
      elevenlabs: {
        configured: true,
        stt_configured: true,
        tts_configured: true,
        male_tts_configured: true,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    listVoicesMock.mockResolvedValue({
      voices: [...STATIC_LOCAL_VOICES],
      default_voice_id: "local_north_truc_ly",
      local_worker_ready: false,
      google_tts_available: true,
    });

    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: updateVoicePreferencesMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection selectedChild={CHILD_1} />
      </AppServicesContext.Provider>,
    );

    // Because local_only blocks ElevenLabs on backend and fresh /voice/voices reported local_worker_ready=false,
    // the parent MUST still see the offline hint prompting them to enable "Máy này + Dự phòng trực tuyến".
    expect(
      await screen.findByTestId("teacher-voice-worker-offline-hint"),
    ).toBeInTheDocument();
  });

  it("seeds STT/TTS status immediately from /voice/status (never stuck on Đang kiểm tra nhận diện giọng nói) and retains down local worker routing health past 30s", () => {
    resetVoiceEngineStatus();
    expect(getVoiceEngineStatus().stt.tier).toBe("idle");

    const nowSpy = vi.spyOn(Date, "now");
    nowSpy.mockReturnValue(1_000_000);
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: false,
        available: false,
        stt_ready: false,
        tts_ready: false,
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });

    const seeded = getVoiceEngineStatus();
    expect(seeded.stt.tier).toBe("browser_wasm");
    expect(seeded.stt.engineLabel).not.toContain("Đang kiểm tra");
    expect(seeded.tts.tier).toBe("local_offline");
    expect(seeded.tts.engineLabel).not.toContain("Đang kiểm tra");

    // Advance 65s (> 30s fresh window, < 120s known-down retention): routing health MUST still remember local is down!
    nowSpy.mockReturnValue(1_065_000);
    const retained = getVoiceEngineHealthForRouting();
    expect(retained).not.toBeNull();
    expect(retained?.local.available).toBe(false);
    nowSpy.mockRestore();
  });

  it("DifficultWordsScreen honors AppStoreContext.selectedChildId when ?childId= is omitted so Thầy giáo never resets to children[0]'s Cô giáo", async () => {
    const childFemaleFirst: ChildProfileDTO = {
      ...CHILD_1,
      settings: {
        voice_preferences: {
          voice_id: "local_north_truc_ly",
          gender: "female",
          region: "north",
          speed: 0.9,
          updated_at: 1_900_000_000_000,
        },
      },
    };
    hydrateTeacherVoiceFromChildProfile(CHILD_2);
    expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
    expect(getEffectiveTeacherPersona().gender).toBe("male");

    const listWordsMock = vi.fn().mockResolvedValue([]);
    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([childFemaleFirst, CHILD_2]),
        get: vi.fn().mockResolvedValue(CHILD_2),
        updateVoicePreferences: updateVoicePreferencesMock,
      },
      difficultWordService: {
        list: listWordsMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    const storeValue = {
      selectedChildId: CHILD_2.id,
      setSelectedChildId: vi.fn(),
      activeSessionId: null,
      setActiveSessionId: vi.fn(),
      clearState: vi.fn(),
    } as unknown as React.ContextType<typeof AppStoreContext>;

    render(
      <AuthRuntimeContext.Provider value={TEST_AUTH_RUNTIME}>
        <AppServicesContext.Provider value={services}>
          <AppStoreContext.Provider value={storeValue}>
            <DifficultWordsScreen />
          </AppStoreContext.Provider>
        </AppServicesContext.Provider>
      </AuthRuntimeContext.Provider>,
    );

    await waitFor(() =>
      expect(listWordsMock).toHaveBeenCalledWith(CHILD_2.id, expect.anything()),
    );
    expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
    expect(getEffectiveTeacherPersona().gender).toBe("male");
  });

  it("BrowserWasmTtsClient keeps both female and male Vietnamese ONNX models warm simultaneously for 0ms gender switching", async () => {
    const postedMessages: Array<{
      type?: string;
      id?: string;
      gender?: string;
    }> = [];
    class FakeDualWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      postMessage(msg: { type?: string; id?: string; gender?: string }) {
        postedMessages.push(msg);
        queueMicrotask(() => {
          this.onmessage?.({
            data: { type: "ready", id: msg.id, gender: msg.gender },
          } as MessageEvent);
        });
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", FakeDualWorker);

    const client = new BrowserWasmTtsClient();
    await client.init({ gender: "female" });
    await client.init({ gender: "male" });

    expect(client.isReady("female")).toBe(true);
    expect(client.isReady("male")).toBe(true);
    expect(postedMessages.map((m) => m.gender)).toEqual(["female", "male"]);
    client.dispose();
    vi.unstubAllGlobals();
  });

  it("TtsPlayback plays bundled static /audio/voice-previews/<voice_id>.mp3 instantly when voice_preview runs offline without showing preview error", async () => {
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: false,
        available: false,
        stt_ready: false,
        tts_ready: false,
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });

    const fakeMp3Bytes = new Uint8Array(512);
    fakeMp3Bytes[0] = 0xff;
    fakeMp3Bytes[1] = 0xfb;
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input) => {
        const url = String(input);
        if (url.includes("/audio/voice-previews/local_north_thien_minh.mp3")) {
          return new Response(fakeMp3Bytes, {
            status: 200,
            headers: { "Content-Type": "audio/mpeg" },
          });
        }
        return new Response("not found", { status: 404 });
      });

    const playedSrcs: string[] = [];
    class StaticPreviewAudio {
      src = "";
      currentTime = 0;
      duration = 2.4;
      paused = true;
      ended = false;
      playbackRate = 1;
      defaultPlaybackRate = 1;
      preservesPitch = true;
      preload = "auto";
      onloadedmetadata: (() => void) | null = null;
      ontimeupdate: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      onstalled: (() => void) | null = null;
      constructor(url = "") {
        this.src = url;
      }
      play() {
        playedSrcs.push(this.src);
        this.paused = false;
        queueMicrotask(() => {
          this.currentTime = this.duration;
          this.ended = true;
          this.onended?.();
        });
        return Promise.resolve();
      }
      pause() {
        this.paused = true;
      }
      removeAttribute() {}
      load() {}
    }
    vi.stubGlobal("Audio", StaticPreviewAudio);

    const speechMock = {
      synthesize: vi.fn().mockRejectedValue(
        Object.assign(new Error("Offline"), {
          status: 503,
          code: "LOCAL_VOICE_UNCONFIGURED",
        }),
      ),
      synthesizePhonics: vi.fn(),
      transcribe: vi.fn(),
    } as unknown as SpeechService;

    const player = new TtsPlayback(speechMock, {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    } as unknown as VoiceStudioService);

    await expect(
      player.play(
        "Chào con, hôm nay thầy trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
        {
          coaching: true,
          cacheScope: "COACHING",
          isPrivateBook: false,
          bypassSessionLock: true,
          utteranceKind: "voice_preview",
        },
      ),
    ).resolves.toBeUndefined();

    expect(fetchSpy).toHaveBeenCalledWith(
      expect.stringContaining(
        "/audio/voice-previews/local_north_thien_minh.mp3",
      ),
      expect.anything(),
    );
    // Tier-0 static preview MUST NOT wait on backend /voice/text-to-speech!
    expect(speechMock.synthesize).not.toHaveBeenCalled();
    expect(playedSrcs).toHaveLength(1);

    // Also verify ReadingScreen's playWithWordTimings(sample.split(" "), { utteranceKind: "voice_preview", bypassSessionLock: true })
    // plays the bundled static MP3 at Tier 0 without hitting synthesizeTimed!
    const studioTimedSpy = vi.fn();
    const timedPlayer = new TtsPlayback(speechMock, {
      listVoices: vi.fn(),
      synthesizeTimed: studioTimedSpy,
    } as unknown as VoiceStudioService);
    const previewWords =
      "Chào con, hôm nay thầy trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.".split(
        " ",
      );
    await expect(
      timedPlayer.playWithWordTimings(previewWords, {
        cacheScope: "COACHING",
        isPrivateBook: false,
        bypassSessionLock: true,
        utteranceKind: "voice_preview",
      }),
    ).resolves.toBeUndefined();
    expect(studioTimedSpy).not.toHaveBeenCalled();
    expect(playedSrcs).toHaveLength(2);

    fetchSpy.mockRestore();
    vi.unstubAllGlobals();
  });

  it("preserves and persists pre-child Dashboard Thầy giáo selection even when child profile has an older saved Cô giáo preference", async () => {
    const updateVoicePrefsMock = vi.fn().mockResolvedValue(CHILD_1);
    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: updateVoicePrefsMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    // 1. User picks Thầy giáo AI on Dashboard BEFORE selecting any child (childId: null)
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
      updatedAt: 2_000_000_000_000,
      childId: null,
    });

    const childWithOldFemalePref: ChildProfileDTO = {
      ...CHILD_1,
      settings: {
        voice_preferences: {
          voice_id: "local_north_truc_ly",
          gender: "female",
          region: "north",
          speed: 0.9,
          updated_at: 1_500_000_000_000,
        },
      },
    };

    // 2. DashboardScreen onSelect calls hydrateTeacherVoiceFromChildProfile(child, { force: true })
    hydrateTeacherVoiceFromChildProfile(childWithOldFemalePref, {
      force: true,
    });
    expect(getEffectiveVoiceId()).toBe("local_north_thien_minh");
    expect(getEffectiveTeacherPersona().gender).toBe("male");

    // 3. AiTeacherVoiceSection mounts/updates with selectedChild -> persists Thầy giáo to backend!
    render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection selectedChild={childWithOldFemalePref} />
      </AppServicesContext.Provider>,
    );
    await waitFor(() =>
      expect(updateVoicePrefsMock).toHaveBeenCalledWith(
        CHILD_1.id,
        expect.objectContaining({
          voice_id: "local_north_thien_minh",
          gender: "male",
          region: "north",
        }),
      ),
    );
  });

  it("ReadingVoiceSettings 'Dùng giọng mặc định' preserves active Thầy giáo gender and quick persona buttons play instant preview", async () => {
    const user = userEvent.setup();
    const onPreview = vi.fn();
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_central_quang_son",
      gender: "male",
      region: "central",
    });

    render(
      <ReadingVoiceSettings onPreview={onPreview} onStopPreview={vi.fn()} />,
    );
    await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
    await screen.findByRole("radio", { name: /Thầy Quang Sơn/ });

    // Clicking "Dùng giọng mặc định" resets region to north while keeping Thầy giáo AI (male)!
    await user.click(
      screen.getByRole("button", { name: "Dùng giọng mặc định" }),
    );
    expect(getEffectiveTeacherPersona().gender).toBe("male");
    expect(getEffectiveVoiceId()).toBe("local_north_thien_minh");

    // Clicking quick persona button immediately triggers adapted preview audio
    onPreview.mockClear();
    await user.click(screen.getByTestId("voice-modal-teacher-female"));
    await waitFor(() =>
      expect(onPreview).toHaveBeenCalledWith(
        expect.stringContaining("cô trò mình"),
      ),
    );
    onPreview.mockClear();
    await user.click(screen.getByTestId("voice-modal-teacher-male"));
    await waitFor(() =>
      expect(onPreview).toHaveBeenCalledWith(
        expect.stringContaining("thầy trò mình"),
      ),
    );
  });

  it("BrowserWasmTtsClient updates readyGenders when worker posts low-memory eviction event", async () => {
    let workerInstance: {
      onmessage: ((ev: MessageEvent) => void) | null;
    } | null = null;
    class EvictingWorker {
      onmessage: ((ev: MessageEvent) => void) | null = null;
      onerror: ((ev: ErrorEvent) => void) | null = null;
      constructor() {
        // eslint-disable-next-line @typescript-eslint/no-this-alias
        workerInstance = this;
      }
      postMessage(msg: { type?: string; id?: string; gender?: string }) {
        queueMicrotask(() => {
          if (msg.type === "init" && msg.gender === "male") {
            this.onmessage?.({
              data: { type: "evicted", gender: "female" },
            } as MessageEvent);
          }
          this.onmessage?.({
            data: { type: "ready", id: msg.id, gender: msg.gender },
          } as MessageEvent);
        });
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", EvictingWorker);
    const client = new BrowserWasmTtsClient();
    await client.init({ gender: "female" });
    expect(client.isReady("female")).toBe(true);
    await client.init({ gender: "male" });
    expect(workerInstance).not.toBeNull();
    expect(client.isReady("male")).toBe(true);
    expect(client.isReady("female")).toBe(false);
    client.dispose();
    vi.unstubAllGlobals();
  });

  it("synchronizes the chosen voice end-to-end across book reading, wrong-word retry, phonics, difficult words, and bidirectional persona until changed again", async () => {
    const { createSpeechService } = await import("@/lib/api/speech-service");
    const { setSpeechPreferences } =
      await import("@/lib/reading/speech-preferences");
    const { buildPhonicsLesson } = await import("@/lib/reading/phonics-lesson");

    // 1. Bidirectional adaptTextToTeacherPersona (Cô <-> Thầy) preserves collective "thầy cô", fairy-tale roles, and quotes
    expect(
      adaptTextToTeacherPersona(
        "Thầy khen bé đọc chữ “thầy” và câu chuyện về thầy thuốc rất giỏi! Phong cách thầy cô rất ấm áp.",
        "female",
      ),
    ).toBe(
      "Cô khen bé đọc chữ “thầy” và câu chuyện về thầy thuốc rất giỏi! Phong cách thầy cô rất ấm áp.",
    );
    expect(
      adaptTextToTeacherPersona(
        "Cô khen bé đọc chữ “cô” và câu chuyện về cô tiên rất giỏi! Phong cách thầy cô rất ấm áp.",
        "male",
      ),
    ).toBe(
      "Thầy khen bé đọc chữ “cô” và câu chuyện về cô tiên rất giỏi! Phong cách thầy cô rất ấm áp.",
    );

    // 2. Select Thầy Thái Sơn (Miền Nam, 1.05x) -> must stay locked across Reading, Wrong-Word Retry, Phonics, and Difficult Words
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_south_thai_son",
      gender: "male",
      region: "south",
      speed: 1.05,
    });
    lockSessionVoice("reading-session-sync-all");

    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    const capturedRequests: Array<{
      readonly url: string;
      readonly body: Record<string, unknown>;
    }> = [];
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async (input, init) => {
        const url = String(input);
        const body =
          init?.body && typeof init.body === "string"
            ? (JSON.parse(init.body) as Record<string, unknown>)
            : {};
        capturedRequests.push({ url, body });
        if (url.endsWith("/voice/text-to-speech/phonics")) {
          return new Response(
            JSON.stringify({
              audio_base64: btoa("wav-bytes"),
              content_type: "audio/mpeg",
              duration_seconds: 0.4,
              step_timings: [
                { id: "s0", index: 0, start: 0, end: 0.1 },
                { id: "s1", index: 1, start: 0.1, end: 0.2 },
                { id: "s2", index: 2, start: 0.2, end: 0.3 },
                { id: "s3", index: 3, start: 0.3, end: 0.4 },
              ],
              provider: "local",
              resolved_voice_id: "local_south_thai_son",
              region: "south",
              model_version: "vieneu-v3-turbo-onnx-fp32-3.8.5",
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "Content-Type": "audio/mpeg" },
        });
      });

    try {
      const speechService = createSpeechService();
      // Reading coaching prompt
      await speechService.synthesize("Thầy đọc mẫu cho con nhé.", {
        cacheScope: "COACHING",
      });
      // Wrong-word retry single word sample
      await speechService.synthesize("mốt", {
        wordSample: true,
        cacheScope: "CATALOG",
      });
      // Difficult words practice (bypassSessionLock: true)
      await speechService.synthesize("mốt", {
        wordSample: true,
        bypassSessionLock: true,
        cacheScope: "CATALOG",
      });
      // Phonics lesson
      const lesson = buildPhonicsLesson("mốt");
      expect(lesson.supported).toBe(true);
      if (lesson.supported) {
        await speechService.synthesizePhonics?.(
          lesson.steps.map((s) => ({
            id: s.id,
            spokenText: s.spokenText,
            pauseAfterMs: s.pauseAfterMs,
          })),
          { bypassSessionLock: true, cacheScope: "COACHING" },
        );
      }

      expect(capturedRequests).toHaveLength(4);
      for (const req of capturedRequests) {
        expect(req.body.voice_id).toBe("local_south_thai_son");
        expect(req.body.speed).toBe(1.05);
      }

      // Even when stored voiceId is null with explicit male gender (Northern Male), SpeechService MUST still send local_north_thien_minh!
      capturedRequests.length = 0;
      applyGlobalTeacherVoiceSelection({
        voiceId: "local_north_thien_minh",
        storedVoiceId: null,
        gender: "male",
        region: "north",
        speed: 0.95,
      });
      await speechService.synthesize("Con đọc từ trên màn hình nhé.", {
        bypassSessionLock: true,
        cacheScope: "COACHING",
      });
      expect(capturedRequests[0]?.body.voice_id).toBe("local_north_thien_minh");
      expect(capturedRequests[0]?.body.speed).toBe(0.95);

      // Switching back to default Cô Trúc Ly (storedVoiceId: null) in the same ms updates existing session lock immediately!
      applyGlobalTeacherVoiceSelection({
        voiceId: "local_north_truc_ly",
        storedVoiceId: null,
        gender: "female",
        region: "north",
        speed: 0.9,
      });
      const relocked = lockSessionVoice("reading-session-sync-all");
      expect(relocked.voiceId).toBe("local_north_truc_ly");
      expect(relocked.gender).toBe("female");
      expect(relocked.speed).toBe(0.9);
      void setSpeechPreferences;
    } finally {
      fetchSpy.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it("resets preview buttons from 'Dừng nghe thử' back to 'Nghe thử giọng' / 'Nghe thử' immediately when playback finishes (including device playback)", async () => {
    const user = userEvent.setup();

    // 1. Dashboard AiTeacherVoiceSection: button toggles "Nghe thử giọng" -> "Dừng nghe thử" -> "Nghe thử giọng"
    let resolvePreview!: () => void;
    speechPlayerPlayMock.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolvePreview = resolve;
        }),
    );

    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: updateVoicePreferencesMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    const { unmount } = render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection selectedChild={CHILD_1} />
      </AppServicesContext.Provider>,
    );

    const previewBtn = screen.getByTestId("teacher-voice-preview-btn");
    expect(previewBtn).toHaveTextContent("Nghe thử giọng");

    await user.click(previewBtn);
    expect(previewBtn).toHaveTextContent("Dừng nghe thử");

    resolvePreview();
    await waitFor(() => {
      expect(previewBtn).toHaveTextContent("Nghe thử giọng");
    });
    unmount();

    // 2. ReadingVoiceSettings modal: toggles "Nghe thử" -> "Dừng nghe thử" -> "Nghe thử" when async onPreview resolves
    let resolveModalPreview!: () => void;
    const modalPreviewMock = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveModalPreview = resolve;
        }),
    );
    const { unmount: unmountModal } = render(
      <ReadingVoiceSettings
        isPreviewing={false}
        onPreview={modalPreviewMock}
        onStopPreview={vi.fn()}
      />,
    );
    await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
    const modalBtn = await screen.findByRole("button", { name: "Nghe thử" });
    await user.click(modalBtn);
    expect(
      screen.getByRole("button", { name: "Dừng nghe thử" }),
    ).toBeInTheDocument();

    resolveModalPreview();
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: "Nghe thử" }),
      ).toBeInTheDocument();
    });
    unmountModal();
  });

  it("completes a device voice preview promptly when the audio end event is missing", async () => {
    vi.useFakeTimers();
    const device = installDeviceTtsFixture({ autoFinish: false });
    const synthMock = vi
      .fn()
      .mockRejectedValue(new Error("503 LOCAL_TTS_UNAVAILABLE"));
    const player = new TtsPlayback(
      { synthesize: synthMock } as unknown as SpeechService,
      {} as VoiceStudioService,
    );
    const options = {
      coaching: true,
      cacheScope: "COACHING",
      bypassSessionLock: true,
      utteranceKind: "voice_preview",
    } as const;
    try {
      const playPromise = player.play(
        "Mời con nghe câu đọc mẫu của thầy.",
        options,
      );
      void playPromise.catch(() => {});
      await vi.advanceTimersByTimeAsync(20);
      expect(synthMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ timeoutMs: 12_000 }),
      );
      expect(player.getState()).toBe("playing");
      const audio = device.audio[0];
      audio.currentTime = audio.duration;
      audio.paused = true;
      audio.ended = true;
      await vi.advanceTimersByTimeAsync(1_000);
      expect(player.getState()).toBe("completed");
      await playPromise;

      synthMock.mockClear();
      setCachedVoiceEngineHealth({
        default_mode: "local_only",
        default_voice_id: "local_north_truc_ly",
        local: {
          available: false,
          stt_ready: false,
          tts_ready: false,
          tts_error_code: "LOCAL_TTS_UNAVAILABLE",
        },
        google: {
          stt_configured: false,
          tts_configured: false,
          stt_cooldown: false,
          tts_cooldown: false,
        },
      });
      const offlinePhrase = "Hôm nay mình luyện đọc câu này.";
      const offlinePreview = player.play(offlinePhrase, options);
      void offlinePreview.catch(() => {});
      await vi.advanceTimersByTimeAsync(20);
      // The first fallback initialized the device engine. An unavailable
      // worker must not delay this warm preview.
      expect(device.isReady()).toBe(true);
      expect(synthMock).not.toHaveBeenCalled();
      expect(player.getState()).toBe("playing");
      device.audio[1].finish();
      await offlinePreview;
      expect(device.synthesize).toHaveBeenCalledTimes(2);
      expect(device.browserSpeak).not.toHaveBeenCalled();

      // Simulate a cold device after eviction and keep coverage of the
      // shorter server time budget for a cached preview.
      device.isReady.mockReturnValue(false);
      const coldPhrase = "Cùng đọc thêm một câu nhé.";
      const coldPreview = player.play(coldPhrase, options);
      void coldPreview.catch(() => {});
      await vi.advanceTimersByTimeAsync(20);
      expect(synthMock).toHaveBeenCalledWith(
        coldPhrase,
        expect.objectContaining({ timeoutMs: 4_500 }),
      );
      expect(player.getState()).toBe("playing");
      device.audio[2].finish();
      await coldPreview;
      expect(device.synthesize).toHaveBeenCalledTimes(3);
      expect(device.browserSpeak).not.toHaveBeenCalled();
    } finally {
      player.dispose();
      vi.useRealTimers();
    }
  });

  it("preserves collective 'cô thầy', 'thầy cô giáo', and 'cô thầy giáo' bidirectionally in adaptTextToTeacherPersona", () => {
    expect(
      adaptTextToTeacherPersona(
        "Em chào thầy cô giáo và cô thầy ở trường ạ. Cô khen con!",
        "male",
      ),
    ).toBe("Em chào thầy cô giáo và cô thầy ở trường ạ. Thầy khen con!");

    expect(
      adaptTextToTeacherPersona(
        "Em chào thầy cô giáo và cô thầy giáo ở trường ạ. Thầy khen con!",
        "female",
      ),
    ).toBe("Em chào thầy cô giáo và cô thầy giáo ở trường ạ. Cô khen con!");
  });

  it("persists pending voiceSwitched across reload and auto-resyncs 409 SESSION_VOICE_LOCKED when resuming a server-locked session after a global Dashboard switch", async () => {
    vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    // 1. Session locked initially to female voice, then switched globally on Dashboard
    lockSessionVoice("sess-reload-sync", { voiceId: "local_north_truc_ly" });
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_thien_minh",
      gender: "male",
      region: "north",
    });

    // Simulate full browser reload: clear in-memory caches while keeping sessionStorage + localStorage
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();

    expect(hasPendingSessionVoiceSwitch("sess-reload-sync")).toBe(true);
    lockSessionVoice("sess-reload-sync");

    fetchSpy.mockResolvedValueOnce(
      new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 200,
        headers: {
          "content-type": "audio/mpeg",
          "x-resolved-voice-id": "local_north_thien_minh",
        },
      }),
    );

    const speechSvc = createSpeechService();
    await speechSvc.synthesize("Đến lượt con đọc nhé.", {
      cacheScope: "COACHING",
    });

    const firstHeaders = new Headers(
      (fetchSpy.mock.calls[0]?.[1] as RequestInit)?.headers,
    );
    expect(firstHeaders.get("X-Voice-Lock-Update")).toBe("1");
    // Cleared after 200 OK so subsequent utterances do not resend X-Voice-Lock-Update
    expect(hasPendingSessionVoiceSwitch("sess-reload-sync")).toBe(false);

    // 2. Cross-tab / server-resumed session that was NOT in sessionStorage when Dashboard switched voice:
    // Backend returns 409 SESSION_VOICE_LOCKED on first attempt -> service auto-retries once with X-Voice-Lock-Update: 1
    window.sessionStorage.clear();
    resetVoiceLockAndPolicyForTests();
    lockSessionVoice("sess-cross-tab-server");
    expect(hasPendingSessionVoiceSwitch("sess-cross-tab-server")).toBe(false);

    fetchSpy
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ detail: { code: "SESSION_VOICE_LOCKED" } }),
          {
            status: 409,
            headers: { "content-type": "application/json" },
          },
        ),
      )
      .mockResolvedValueOnce(
        new Response(new Uint8Array([9, 8, 7, 6]), {
          status: 200,
          headers: {
            "content-type": "audio/mpeg",
            "x-resolved-voice-id": "local_north_thien_minh",
          },
        }),
      );

    await speechSvc.synthesize("Con đọc rất tốt!", {
      cacheScope: "COACHING",
    });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    const retryHeaders = new Headers(
      (fetchSpy.mock.calls[2]?.[1] as RequestInit)?.headers,
    );
    expect(retryHeaders.get("X-Voice-Lock-Update")).toBe("1");
    expect(hasPendingSessionVoiceSwitch("sess-cross-tab-server")).toBe(false);
  });

  it.each(["game_memory_11111111", "practice_child_11111111"])(
    "strips synthetic client session ID %s across services and keeps region tabs unlocked in ReadingVoiceSettings",
    async (sessionId) => {
      vi.stubEnv("NEXT_PUBLIC_API_URL", "http://127.0.0.1:8000");
      const user = userEvent.setup();
      const fetchSpy = vi
        .fn()
        .mockImplementation(
          async (input: RequestInfo | URL, init?: RequestInit) => {
            const url = String(input);
            const path = new URL(url).pathname;
            const method = init?.method ?? "GET";
            if (path === "/voice/status" && method === "GET") {
              return Response.json({
                default_mode: "local_only",
                default_voice_id: "local_north_thien_minh",
                local: { available: true, stt_ready: true, tts_ready: true },
                google: {
                  stt_configured: false,
                  tts_configured: false,
                  stt_cooldown: false,
                  tts_cooldown: false,
                },
              });
            }
            if (path === "/voice/text-to-speech/timed" && method === "POST") {
              return new Response(
                JSON.stringify({
                  audio_base64: btoa("RIFF"),
                  content_type: "audio/mpeg",
                  duration_seconds: 0.4,
                  words: [{ index: 0, start: 0, end: 0.4 }],
                  resolved_voice_id: "local_north_thien_minh",
                }),
                {
                  status: 200,
                  headers: { "content-type": "application/json" },
                },
              );
            }
            if (path !== "/voice/text-to-speech" || method !== "POST") {
              throw new Error(`Unexpected voice request: ${path}`);
            }
            return new Response(new Uint8Array([1, 2, 3]), {
              status: 200,
              headers: { "content-type": "audio/mpeg" },
            });
          },
        );
      vi.stubGlobal("fetch", fetchSpy);

      const actualStudioMod = await vi.importActual<
        typeof import("@/lib/api/voice-studio-service")
      >("@/lib/api/voice-studio-service");
      const realStudio = actualStudioMod.createVoiceStudioService();
      const realSpeech = createSpeechService();

      applyGlobalTeacherVoiceSelection({
        voiceId: "local_north_thien_minh",
        gender: "male",
        region: "north",
        modelVersion: "vieneu-v3-turbo-onnx-hybrid-3.8.5",
      });
      setVoicePolicyPreferences({
        modelVersion: "vieneu-v3-turbo-onnx-hybrid-3.8.5",
      });
      lockSessionVoice(sessionId);

      // A legitimate health refresh may overlap these writes on a slower runner.
      const healthRefresh = fetchVoiceEngineHealth();
      await realSpeech.synthesize("Xin chào.", { cacheScope: "COACHING" });
      await realStudio.synthesizeTimed(["Xin"]);
      await realStudio.updateSessionVoiceLock?.({
        sessionId,
        voiceId: "local_south_thai_son",
      });
      await healthRefresh;

      // Other mounted features may finish background reads or greeting warmups.
      // Keep this contract scoped to the two requested utterances, while
      // rejecting every session-lock request for these synthetic session IDs.
      expect(
        fetchSpy.mock.calls.filter(([input]) =>
          new URL(String(input)).pathname.includes("/session-lock"),
        ),
      ).toHaveLength(0);
      const speechCalls = fetchSpy.mock.calls.filter(([input, init]) => {
        if ((init?.method ?? "GET") !== "POST") return false;
        const path = new URL(String(input)).pathname;
        const body = JSON.parse(String(init?.body ?? "{}"));
        return (
          (path === "/voice/text-to-speech" && body.text === "Xin chào.") ||
          (path === "/voice/text-to-speech/timed" &&
            JSON.stringify(body.words) === JSON.stringify(["Xin"]))
        );
      });
      expect(
        speechCalls.map(([input, init]) => ({
          path: new URL(String(input)).pathname,
          method: init?.method ?? "GET",
        })),
      ).toEqual([
        { path: "/voice/text-to-speech", method: "POST" },
        { path: "/voice/text-to-speech/timed", method: "POST" },
      ]);
      for (const call of speechCalls) {
        const body = JSON.parse(String((call[1] as RequestInit)?.body ?? "{}"));
        expect(body.session_id).toBeUndefined();
      }

      // Inside ReadingVoiceSettings while game_memory_* is active, clicking Miền Nam tab MUST switch voice
      // and preview before listVoices resolves still honors active male persona
      let resolveListVoices!: (val: unknown) => void;
      listVoicesMock.mockReturnValueOnce(
        new Promise((resolve) => {
          resolveListVoices = resolve;
        }),
      );
      const previewSpy = vi.fn().mockResolvedValue(undefined);
      render(
        <ReadingVoiceSettings onPreview={previewSpy} onStopPreview={vi.fn()} />,
      );
      await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
      expect(
        screen.queryByTestId("session-voice-lock-badge"),
      ).not.toBeInTheDocument();

      // Preview while listVoices is still loading speaks male "thầy trò mình"
      await user.click(screen.getByRole("button", { name: "Nghe thử" }));
      await waitFor(() => {
        expect(previewSpy).toHaveBeenCalledWith(
          "Chào con, hôm nay thầy trò mình cùng đọc sách bài Hai mươi mốt bông hoa nhé.",
        );
      });

      resolveListVoices({
        voices: [...STATIC_LOCAL_VOICES],
        default_voice_id: "local_north_truc_ly",
        local_worker_ready: true,
      });
      await user.click(await screen.findByRole("button", { name: "Miền Nam" }));
      await waitFor(() => {
        expect(getEffectiveVoiceId()).toBe("local_south_thai_son");
      });
    },
  );

  it("deduplicates concurrent prefetch and play in TtsPlayback and clears activeSessionLock when ComprehensionQuestion unmounts", async () => {
    // 1. Concurrent prefetch + play with bypassSessionLock shares 1 single synthesize call
    let resolveSynth!: (blob: Blob) => void;
    const synthMock = vi.fn(
      () =>
        new Promise<Blob>((resolve) => {
          resolveSynth = resolve;
        }),
    );
    vi.spyOn(HTMLMediaElement.prototype, "play").mockImplementation(function (
      this: HTMLMediaElement,
    ) {
      queueMicrotask(() => {
        this.onended?.(new Event("ended"));
      });
      return Promise.resolve();
    });
    const player = new TtsPlayback(
      {
        synthesize: synthMock,
        transcribe: vi.fn(),
      } as unknown as SpeechService,
      {
        listVoices: vi.fn(),
        synthesizeTimed: vi.fn(),
      } as unknown as VoiceStudioService,
    );

    const p1 = player.prefetch("Đến lượt con đọc nhé.", {
      coaching: true,
      bypassSessionLock: true,
    });
    const p2 = player.play("Đến lượt con đọc nhé.", {
      coaching: true,
      bypassSessionLock: true,
    });
    expect(synthMock).toHaveBeenCalledTimes(1);
    resolveSynth(new Blob([new Uint8Array([1, 2, 3])], { type: "audio/mpeg" }));
    await Promise.all([p1, p2]);
    expect(synthMock).toHaveBeenCalledTimes(1);

    // 2. ComprehensionQuestion unmount clears activeSessionId so lock never leaks to Dashboard/Games
    const comprehensionServices = {
      comprehensionService: {
        getQuestion: vi.fn().mockReturnValue(new Promise(() => {})),
        submitAnswer: vi.fn(),
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;
    const { unmount } = render(
      <AppServicesContext.Provider value={comprehensionServices}>
        <ComprehensionQuestion
          child={CHILD_1}
          onComplete={vi.fn()}
          sessionId="quiz-session-leak-test"
        />
      </AppServicesContext.Provider>,
    );
    expect(getActiveSessionVoiceLock()?.sessionId).toBe(
      "quiz-session-leak-test",
    );
    unmount();
    expect(getActiveSessionVoiceLock()).toBeNull();
  });

  it("hides teacher-voice-worker-offline-hint and warms WASM TTS immediately on Dashboard in Chỉ máy này mode when Browser WASM TTS is supported", async () => {
    const initGenders: string[] = [];
    class StubWasmWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: { type: string; id: string; gender?: string }) {
        if (msg.type === "init") {
          const gender = msg.gender ?? "female";
          initGenders.push(gender);
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: "ready",
                id: msg.id,
                gender,
                modelVersion: "test-wasm-v1",
              },
            } as MessageEvent);
          });
        }
      }
      terminate() {}
    }

    vi.stubGlobal("Worker", StubWasmWorker);
    expect(detectBrowserWasmTtsSupport().supported).toBe(true);

    listVoicesMock.mockResolvedValue({
      voices: [...STATIC_LOCAL_VOICES],
      default_voice_id: "local_north_truc_ly",
      local_worker_ready: false,
      google_tts_available: false,
    });

    const services = {
      childService: {
        list: vi.fn().mockResolvedValue([CHILD_1]),
        get: vi.fn().mockResolvedValue(CHILD_1),
        updateVoicePreferences: updateVoicePreferencesMock,
      },
    } as unknown as React.ContextType<typeof AppServicesContext>;

    render(
      <AppServicesContext.Provider value={services}>
        <AiTeacherVoiceSection selectedChild={CHILD_1} />
      </AppServicesContext.Provider>,
    );

    expect(screen.getByTestId("teacher-policy-local-only")).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await waitFor(() => {
      expect(listVoicesMock).toHaveBeenCalled();
      expect(initGenders).toContain("female");
    });
    expect(
      screen.queryByTestId("teacher-voice-worker-offline-hint"),
    ).not.toBeInTheDocument();
  });

  it("renders Sẵn sàng pill (not Tạm nghỉ), hides voice-offline-cache-notice, and warms WASM TTS in ReadingVoiceSettings when local worker is unavailable and WASM TTS is supported", async () => {
    const user = userEvent.setup();
    const initGenders: string[] = [];
    class StubWasmWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: { type: string; id: string; gender?: string }) {
        if (msg.type === "init") {
          const gender = msg.gender ?? "female";
          initGenders.push(gender);
          queueMicrotask(() => {
            this.onmessage?.({
              data: {
                type: "ready",
                id: msg.id,
                gender,
                modelVersion: "test-wasm-v1",
              },
            } as MessageEvent);
          });
        }
      }
      terminate() {}
    }

    vi.stubGlobal("Worker", StubWasmWorker);
    expect(detectBrowserWasmTtsSupport().supported).toBe(true);

    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: {
        configured: true,
        available: false,
        stt_ready: false,
        tts_ready: false,
        error_code: "LOCAL_VOICE_UNAVAILABLE",
        tts_error_code: "LOCAL_TTS_UNAVAILABLE",
      },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });

    listVoicesMock.mockResolvedValue({
      voices: [...STATIC_LOCAL_VOICES],
      default_voice_id: "local_north_truc_ly",
      local_worker_ready: false,
      google_tts_available: false,
      cached_voice_ids: ["local_north_truc_ly"],
    });

    render(
      <ReadingVoiceSettings onPreview={vi.fn()} onStopPreview={vi.fn()} />,
    );

    await user.click(screen.getByRole("button", { name: "Giọng đọc" }));
    expect(
      await screen.findByRole("radio", { name: /Trúc Ly/ }),
    ).toBeInTheDocument();

    const pills = screen.getByTestId("voice-health-status-pills");
    expect(pills).toHaveTextContent("Sẵn sàng");
    expect(pills).not.toHaveTextContent("Tạm nghỉ");
    const localPill = Array.from(pills.querySelectorAll("span")).find((el) =>
      el.textContent?.includes("Máy trạm giọng đọc:"),
    );
    expect(localPill).toBeDefined();
    expect(localPill?.className).toContain("border-emerald-200");
    expect(localPill?.className).toContain("bg-emerald-50");
    expect(localPill?.className).toContain("text-emerald-900");

    expect(
      screen.queryByTestId("voice-offline-cache-notice"),
    ).not.toBeInTheDocument();

    await waitFor(() => {
      expect(initGenders).toContain("female");
    });
  });
});
