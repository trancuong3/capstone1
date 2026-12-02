import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechService } from "@/lib/api/speech-service";
import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import {
  DEFAULT_LOCAL_VOICE_ID,
  getActiveSessionVoiceLock,
  getEffectiveVoiceId,
  hasPendingSessionVoiceSwitch,
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
} from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  SPEECH_PREFERENCES_META_STORAGE_KEY,
  SPEECH_PREFERENCES_STORAGE_KEY,
} from "@/lib/reading/speech-preferences";

vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "https://api.example.test",
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      getSession: async () => ({
        data: { session: { access_token: "fixture" } },
      }),
    },
  }),
}));

const selectedVoice = "local_south_thai_son";

function selectInAnotherTab(timestamp: number) {
  const preferences = JSON.stringify({ voiceId: selectedVoice, speed: 1.1 });
  const metadata = JSON.stringify({
    gender: "male",
    updatedAt: timestamp,
    globalSelectionUpdatedAt: timestamp,
  });
  localStorage.setItem(SPEECH_PREFERENCES_STORAGE_KEY, preferences);
  localStorage.setItem(SPEECH_PREFERENCES_META_STORAGE_KEY, metadata);
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: SPEECH_PREFERENCES_STORAGE_KEY,
      newValue: preferences,
    }),
  );
  window.dispatchEvent(
    new StorageEvent("storage", {
      key: SPEECH_PREFERENCES_META_STORAGE_KEY,
      newValue: metadata,
    }),
  );
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  resetSpeechPreferencesCache();
  resetVoiceLockAndPolicyForTests();
});
afterEach(() => vi.unstubAllGlobals());

async function request(kind: "short" | "phonics" | "timed") {
  if (kind === "short")
    return createSpeechService().synthesize("Bé đọc", { ephemeral: true });
  if (kind === "phonics")
    return createSpeechService().synthesizePhonics!(
      [{ id: "step", spokenText: "bờ" }],
      { ephemeral: true },
    );
  return createVoiceStudioService().synthesizeTimed(["Bé", "đọc"], {
    ephemeral: true,
  });
}

function installFetch() {
  const fetch = vi.fn(async (url: string, init?: RequestInit) => {
    if (!url.endsWith("/phonics") && !url.endsWith("/timed"))
      return new Response("audio", {
        headers: { "content-type": "audio/mpeg" },
      });
    return Response.json({
      audio_base64: "YXVkaW8=",
      content_type: "audio/mpeg",
      duration_seconds: 1,
      resolved_voice_id: JSON.parse(init?.body as string).voice_id,
      model_version: "fixture-v1",
      region: "south",
      step_timings: [{ id: "step", index: 0, start: 0, end: 1 }],
      words: [
        { index: 0, start: 0, end: 0.5 },
        { index: 1, start: 0.5, end: 1 },
      ],
    });
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("one selected voice across speech request types", () => {
  it.each(["short", "phonics", "timed"] as const)(
    "uses the latest global selection for %s even when another tab changed it during a session",
    async (kind) => {
      const original = lockSessionVoice("real-reading-session");
      selectInAnotherTab(Date.parse(original.lockedAt) + 1000);
      expect(getEffectiveVoiceId()).toBe(selectedVoice);
      const fetch = installFetch();
      await request(kind);
      const init = fetch.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string)).toMatchObject({
        voice_id: selectedVoice,
        speed: 1.1,
      });
      expect(new Headers(init.headers).get("X-Voice-Lock-Update")).toBe("1");
      expect(getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
    },
  );

  it.each(["short", "phonics", "timed"] as const)(
    "sends the effective default voice explicitly for %s rather than a feature-specific server default",
    async (kind) => {
      const fetch = installFetch();
      await request(kind);
      expect(
        JSON.parse((fetch.mock.calls[0][1] as RequestInit).body as string)
          .voice_id,
      ).toBe(DEFAULT_LOCAL_VOICE_ID);
    },
  );

  it("preserves a session lock when a stale cross-tab update arrives", () => {
    const original = lockSessionVoice("real-reading-session");
    selectInAnotherTab(Date.parse(original.lockedAt) - 1000);
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(original.voiceId);
    expect(hasPendingSessionVoiceSwitch(original.sessionId)).toBe(false);
  });
});
