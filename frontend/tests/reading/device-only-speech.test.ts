import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createDifficultWordService } from "@/lib/api/difficult-word-service";
import { createSpeechService } from "@/lib/api/speech-service";
import {
  applyGlobalTeacherVoiceSelection,
  getVoicePolicyPreferences,
  resetTeacherVoiceForActorSwitch,
  resetVoiceLockAndPolicyForTests,
  setSpeechUploadParent,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";

const { getSession, fetchMock, refreshSession } = vi.hoisted(() => ({
  refreshSession: vi.fn(),
  getSession: vi.fn(),
  fetchMock: vi.fn(),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession,
      refreshSession,
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const optedIn = {
  providerMode: "local_with_google_fallback",
  allowGoogleSttFallback: true,
} as const;
const actor = {
  data: { session: { access_token: "isolated-test-token" } },
  error: null,
};
const child = "22222222-2222-4222-8222-222222222222";
const request = "44444444-4444-4444-8444-444444444444";
const input = () => new Blob(["synthetic"], { type: "audio/wav" });

function submit(route: "stt" | "direct" | "legacy", localRequest = false) {
  const policy = localRequest
    ? { providerMode: "local_only" as const, allowGoogleSttFallback: false }
    : optedIn;
  if (route === "stt")
    return createSpeechService().transcribe(input(), {
      providerMode: policy.providerMode,
      allowGoogleStt: policy.allowGoogleSttFallback,
    });
  const api = createDifficultWordService();
  const fields = {
    audio: input(),
    provider_mode: policy.providerMode,
    allow_google_stt: policy.allowGoogleSttFallback,
  };
  return route === "direct"
    ? api.evaluatePracticeWord!(child, {
        ...fields,
        request_id: request,
        normalized_word: "giấy",
      })
    : api.evaluateAudio(child, request, {
        ...fields,
        completion_request_id: request,
      });
}

describe("device-only speech transport", () => {
  beforeEach(() => {
    window.localStorage.removeItem("viread.voice-policy.v2");
    resetVoiceLockAndPolicyForTests();
    setSpeechUploadParent("fixture-parent");
    getSession.mockReset().mockResolvedValue(actor);
    refreshSession.mockReset();
    fetchMock
      .mockReset()
      .mockImplementation(async () =>
        Response.json({ detail: "fixture" }, { status: 422 }),
      );
    vi.stubGlobal("fetch", fetchMock);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    window.localStorage.removeItem("viread.voice-policy.v2");
    resetVoiceLockAndPolicyForTests();
  });
  for (const route of ["stt", "direct", "legacy"] as const) {
    it(`does not send an old take on ${route} after another tab turned permission off and back on before notification`, async () => {
      setVoicePolicyPreferences(optedIn);
      const waiting = Promise.withResolvers<typeof actor>();
      getSession.mockReturnValue(waiting.promise);
      const outcome = Promise.allSettled([submit(route)]);
      await vi.waitFor(() => expect(getSession).toHaveBeenCalled());
      vi.resetModules();
      const other = await import("@/lib/reading/session-voice-lock");
      other.setSpeechUploadParent("fixture-parent");
      other.setVoicePolicyPreferences({ providerMode: "local_only" });
      other.setVoicePolicyPreferences(optedIn);
      waiting.resolve(actor);
      expect((await outcome)[0].status).toBe("rejected");
      expect(fetchMock).not.toHaveBeenCalled();
      other.resetVoiceLockAndPolicyForTests();
    });
    it(`checks the current choice before starting ${route} even if the other tab's storage event is late`, async () => {
      setVoicePolicyPreferences(optedIn);
      window.localStorage.setItem(
        "viread.voice-policy.v2",
        JSON.stringify({ providerMode: "local_only" }),
      );
      await expect(submit(route)).rejects.toBeDefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`rechecks permission immediately before ${route} sends a file after deferred auth`, async () => {
      setVoicePolicyPreferences(optedIn);
      const waiting = Promise.withResolvers<typeof actor>();
      getSession.mockReturnValue(waiting.promise);
      const outcome = Promise.allSettled([submit(route)]);
      await vi.waitFor(() => expect(getSession).toHaveBeenCalled());
      window.localStorage.removeItem("viread.voice-policy.v2");
      waiting.resolve(actor);
      expect((await outcome)[0].status).toBe("rejected");
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`keeps the default local recording off ${route} even when the caller requests an upload`, async () => {
      expect(getVoicePolicyPreferences().providerMode).toBe("local_only");
      await expect(submit(route)).rejects.toBeDefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`does not upload on ${route} when only speech output has permission`, async () => {
      setVoicePolicyPreferences({
        ...optedIn,
        allowGoogleSttFallback: false,
        allowGoogleTtsFallback: true,
      });
      await expect(submit(route)).rejects.toBeDefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`keeps a local request local on ${route} even if the current setting is less restrictive`, async () => {
      setVoicePolicyPreferences(optedIn);
      await expect(submit(route, true)).rejects.toBeDefined();
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`does not start ${route} when permission is revoked while restoring the session`, async () => {
      setVoicePolicyPreferences(optedIn);
      const waiting = Promise.withResolvers<typeof actor>();
      getSession.mockReturnValue(waiting.promise);
      const outcome = Promise.allSettled([submit(route)]);
      await vi.waitFor(() => expect(getSession).toHaveBeenCalled());
      setVoicePolicyPreferences({ providerMode: "local_only" });
      setVoicePolicyPreferences(optedIn);
      waiting.resolve(actor);
      expect((await outcome)[0].status).toBe("rejected");
      expect(fetchMock).not.toHaveBeenCalled();
    });
    it(`retains the explicit opt-in path for ${route}`, async () => {
      setVoicePolicyPreferences(optedIn);
      await expect(submit(route)).rejects.toBeDefined();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(
        (fetchMock.mock.calls[0][1].body as FormData).get("file"),
      ).toHaveProperty("size", input().size);
    });
  }
  for (const route of ["direct", "legacy"] as const) {
    it.each([true, false])(
      `checks permission on ${route} again after a 401 (revoked %s)`,
      async (revoked) => {
        setVoicePolicyPreferences(optedIn);
        fetchMock.mockResolvedValueOnce(Response.json({}, { status: 401 }));
        const waiting = Promise.withResolvers<typeof actor>();
        refreshSession.mockReturnValue(waiting.promise);
        const outcome = Promise.allSettled([submit(route)]);
        await vi.waitFor(() => expect(refreshSession).toHaveBeenCalledOnce());
        if (revoked) window.localStorage.removeItem("viread.voice-policy.v2");
        waiting.resolve({
          data: { session: { access_token: "renewed-fixture" } },
          error: null,
        });
        expect((await outcome)[0].status).toBe("rejected");
        expect(fetchMock).toHaveBeenCalledTimes(revoked ? 1 : 2);
      },
    );
  }
  it("does not erase a different tab's explicit opt-in or use it before notification", async () => {
    expect(getVoicePolicyPreferences().providerMode).toBe("local_only");
    const key = "viread.voice-policy.v2";
    window.localStorage.setItem(key, JSON.stringify(optedIn));
    applyGlobalTeacherVoiceSelection({ speed: 0.85, region: "central" });
    await expect(submit("stt")).rejects.toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(JSON.parse(window.localStorage.getItem(key)!)).toMatchObject(
      optedIn,
    );
  });
  it("denies a cached grant when the browser blocks access to the current permission", async () => {
    setVoicePolicyPreferences(optedIn);
    const blocked = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    try {
      await expect(submit("stt")).rejects.toBeDefined();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      blocked.mockRestore();
    }
  });
  it.each([null, "{", JSON.stringify({ providerMode: "local_only" })])(
    "does not write a previous permission back when changing speed before storage notification (%s)",
    async (raw) => {
      setVoicePolicyPreferences({ ...optedIn, allowGoogleTtsFallback: true });
      const key = "viread.voice-policy.v2";
      if (raw === null) window.localStorage.removeItem(key);
      else window.localStorage.setItem(key, raw);
      applyGlobalTeacherVoiceSelection({ speed: 0.85 });
      const actual = JSON.parse(window.localStorage.getItem(key) ?? "{}");
      expect(actual.allowGoogleSttFallback).not.toBe(true);
      expect(actual.allowGoogleTtsFallback).not.toBe(true);
      resetVoiceLockAndPolicyForTests();
      expect(getVoicePolicyPreferences()).toMatchObject({
        providerMode: "local_only",
        allowGoogleSttFallback: false,
        allowGoogleTtsFallback: false,
      });
      await expect(submit("stt")).rejects.toBeDefined();
      expect(fetchMock).not.toHaveBeenCalled();
    },
  );
  it("does not turn an unreadable grant into permission while changing the voice", async () => {
    window.localStorage.setItem(
      "viread.voice-policy.v2",
      JSON.stringify({
        ...optedIn,
        speechGrant: [],
      }),
    );
    applyGlobalTeacherVoiceSelection({ region: "central" });
    await expect(submit("stt")).rejects.toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("requires fresh consent for a stored permission without a parent", async () => {
    window.localStorage.setItem(
      "viread.voice-policy.v2",
      JSON.stringify(optedIn),
    );
    await expect(submit("stt")).rejects.toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
    setVoicePolicyPreferences(optedIn);
    await expect(submit("stt")).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("does not grant speech upload when a new voice is chosen", () => {
    applyGlobalTeacherVoiceSelection({ gender: "male", region: "central" });
    expect(getVoicePolicyPreferences().allowGoogleSttFallback).toBe(false);
  });
  it("removes the previous adult's opt-in when the signed-in account changes", () => {
    setVoicePolicyPreferences(optedIn);
    resetTeacherVoiceForActorSwitch();
    expect(getVoicePolicyPreferences().allowGoogleSttFallback).toBe(false);
  });
  it("does not interpret a stored string as affirmative consent", async () => {
    window.localStorage.setItem(
      "viread.voice-policy.v2",
      JSON.stringify({
        ...optedIn,
        allowGoogleSttFallback: "false",
      }),
    );
    await expect(submit("stt")).rejects.toBeDefined();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("cancels a pending take when another tab clears all local settings", async () => {
    setVoicePolicyPreferences(optedIn);
    const waiting = Promise.withResolvers<typeof actor>();
    getSession.mockReturnValue(waiting.promise);
    const outcome = Promise.allSettled([submit("direct")]);
    await vi.waitFor(() => expect(getSession).toHaveBeenCalled());
    window.localStorage.removeItem("viread.voice-policy.v2");
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: null,
        storageArea: window.localStorage,
      }),
    );
    expect(getVoicePolicyPreferences().allowGoogleSttFallback).toBe(false);
    setVoicePolicyPreferences(optedIn);
    waiting.resolve(actor);
    await outcome;
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("ignores permissions from another frame's session storage", () => {
    getVoicePolicyPreferences();
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: "viread.voice-policy.v2",
        newValue: JSON.stringify(optedIn),
        storageArea: window.sessionStorage,
      }),
    );
    expect(getVoicePolicyPreferences().allowGoogleSttFallback).toBe(false);
  });
  it("rejects an empty placeholder on the audio-only legacy endpoint without starting a request", async () => {
    await expect(
      createDifficultWordService().evaluateAudio(child, request, {
        completion_request_id: request,
        audio: new Blob([], { type: "audio/wav" }),
        browser_transcript: "giấy",
        provider_mode: "local_only",
        allow_google_stt: false,
      }),
    ).rejects.toBeDefined();
    expect(getSession).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it("can send a finalized device transcript for evaluation without a file", async () => {
    await expect(
      createDifficultWordService().evaluatePracticeWord!(child, {
        request_id: request,
        normalized_word: "giấy",
        browser_transcript: "giấy",
        audio_quality_status: "BROWSER_WASM_VERIFIED",
        provider_mode: "local_only",
      }),
    ).rejects.toBeDefined();
    expect(fetchMock).toHaveBeenCalledOnce();
    const form = fetchMock.mock.calls[0][1].body as FormData;
    expect(form.has("file")).toBe(false);
    expect(form.get("browser_transcript")).toBe("giấy");
    expect(form.has("browser_confidence")).toBe(false);
  });
});
