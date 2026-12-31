import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSpeechService } from "@/lib/api/speech-service";
import { createVoiceStudioService } from "@/lib/api/voice-studio-service";
import {
  applyGlobalTeacherVoiceSelection,
  captureSessionVoiceSwitch,
  DEFAULT_LOCAL_VOICE_ID,
  flushPendingTeacherVoicePersists,
  getActiveSessionVoiceLock,
  getEffectiveVoiceId,
  hasPendingSessionVoiceSwitch,
  hydrateTeacherVoiceFromChildProfile,
  lockSessionVoice,
  resetTeacherVoiceForActorSwitch,
  resetVoiceLockAndPolicyForTests,
  setVoicePolicyPreferences,
} from "@/lib/reading/session-voice-lock";
import {
  getSpeechPreferences,
  getSpeechPreferencesMeta,
  resetSpeechPreferencesCache,
  setSpeechPreferences,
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

function selectInAnotherTab(timestamp: number, childId?: string) {
  const preferences = JSON.stringify({ voiceId: selectedVoice, speed: 1.1 });
  const metadata = JSON.stringify({
    childId,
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

function deferred() {
  let resolve!: () => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("one selected voice across speech request types", () => {
  it("binds a preselected reading voice to the first verified child without claiming a newer edit", () => {
    const id = "reading-session-a";
    lockSessionVoice(id, {
      voiceId: selectedVoice,
      speed: 0.8,
      forceUpdate: true,
    });
    const save = vi.fn();
    hydrateTeacherVoiceFromChildProfile(
      { id: "first", settings: {} },
      { readingSessionId: id, syncActiveServerSessionLock: save },
    );
    expect(getActiveSessionVoiceLock()).toMatchObject({
      childId: "first",
      voiceId: selectedVoice,
      gender: "male",
      speed: 0.8,
      lockedAt: new Date(0).toISOString(),
    });
    expect(getSpeechPreferencesMeta().globalSelectionUpdatedAt).toBe(0);
    expect(getSpeechPreferences().voiceId).toBeNull();
    expect(hasPendingSessionVoiceSwitch(id)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    resetVoiceLockAndPolicyForTests();
    expect(lockSessionVoice(id)).toMatchObject({
      childId: "first",
      voiceId: selectedVoice,
      speed: 0.8,
    });
    hydrateTeacherVoiceFromChildProfile({
      id: "first",
      settings: {
        voice_preferences: {
          voice_id: "local_central_ngoc_tran",
          gender: "female",
          speed: 1,
          updated_at: 1,
        },
      },
    });
    expect(getEffectiveVoiceId()).toBe("local_central_ngoc_tran");
    hydrateTeacherVoiceFromChildProfile({ id: "second", settings: {} });
    expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
  });

  it.each([undefined, "different-session"])(
    "does not give another tab or lesson an unowned voice (%s)",
    (readingSessionId) => {
      lockSessionVoice("current-session", {
        voiceId: selectedVoice,
        forceUpdate: true,
      });
      hydrateTeacherVoiceFromChildProfile(
        { id: "first", settings: {} },
        { readingSessionId },
      );
      expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
    },
  );

  it.each([
    ["active", 2_000],
    ["active", 3_000],
    ["after reconnect", 2_000],
    ["after reconnect", 3_000],
  ] as const)(
    "keeps the server's actual choice on a successful %s PATCH with timestamp %i",
    async (stage, stamp) => {
      const remote = {
        id: "one",
        settings: {
          voice_preferences: {
            voice_id: "local_central_ngoc_tran",
            speed: 0.9,
            gender: "female",
            region: "central",
            updated_at: stamp,
          },
        },
      };
      const chooseSibling = () =>
        hydrateTeacherVoiceFromChildProfile({ id: "two" });
      const save = vi.fn().mockResolvedValue(remote);
      if (stage === "after reconnect")
        save.mockRejectedValueOnce(new Error("Offline"));
      applyGlobalTeacherVoiceSelection({
        voiceId: selectedVoice,
        childId: "one",
        updatedAt: 2_000,
        persistToBackend: save,
      });
      await settle();
      if (stage === "after reconnect") {
        chooseSibling();
        expect(await flushPendingTeacherVoicePersists(save)).toBe(1);
        expect(getSpeechPreferencesMeta().childId).toBe("two");
        expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
      } else {
        expect(getEffectiveVoiceId()).toBe("local_central_ngoc_tran");
        chooseSibling();
      }
      expect(
        localStorage.getItem("viread.pending-voice-persist.v1"),
      ).toBeNull();
      hydrateTeacherVoiceFromChildProfile(
        {
          id: "one",
          settings: {
            voice_preferences: {
              voice_id: "local_north_truc_ly",
              updated_at: 1_000,
            },
          },
        },
        { force: true },
      );
      expect(getSpeechPreferences()).toMatchObject({
        voiceId: "local_central_ngoc_tran",
        speed: 0.9,
      });
      expect(getSpeechPreferencesMeta().updatedAt).toBe(stamp);
    },
  );

  it.each(["other tab", "server"] as const)(
    "retains a newer voice from the %s across sibling selection and a stale list",
    (source) => {
      const old = {
        id: "one",
        settings: {
          voice_preferences: {
            voice_id: "local_north_truc_ly",
            updated_at: 1_000,
          },
        },
      };
      hydrateTeacherVoiceFromChildProfile(old);
      if (source === "other tab") selectInAnotherTab(2_000, "one");
      else
        hydrateTeacherVoiceFromChildProfile({
          id: "one",
          settings: {
            voice_preferences: {
              voice_id: selectedVoice,
              speed: 1.1,
              updated_at: 2_000,
            },
          },
        });
      expect(getEffectiveVoiceId()).toBe(selectedVoice);
      hydrateTeacherVoiceFromChildProfile({ id: "two" });
      expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
      hydrateTeacherVoiceFromChildProfile(old, { force: true });
      expect(getSpeechPreferences()).toMatchObject({
        voiceId: selectedVoice,
        speed: 1.1,
      });
      expect(getSpeechPreferencesMeta().updatedAt).toBe(2_000);
    },
  );

  it("safeguards a pending choice across a reload before PATCH is acknowledged", async () => {
    const gate = deferred();
    const save = vi.fn().mockReturnValue(gate.promise);
    const key = "viread.pending-voice-persist.v1";
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      persistToBackend: save,
    });
    const pending = localStorage.getItem(key);
    expect(pending).not.toBeNull();
    expect(JSON.parse(pending!)).toMatchObject({
      one: { voice_id: selectedVoice },
    });
    expect(await flushPendingTeacherVoicePersists(save)).toBe(0);
    expect(save).toHaveBeenCalledOnce();
    gate.resolve();
    await settle();
    expect(localStorage.getItem(key)).toBeNull();
    // Fresh page with exactly the outbox snapshot the previous page left before unload.
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    localStorage.setItem(key, pending!);
    const tryAgain = vi.fn().mockResolvedValue(undefined);
    expect(await flushPendingTeacherVoicePersists(tryAgain)).toBe(1);
    expect(tryAgain).toHaveBeenCalledExactlyOnceWith(
      "one",
      save.mock.calls[0][1],
    );
    expect(localStorage.getItem(key)).toBeNull();
  });

  it.each(["in flight", "queued", "saved", "retried"] as const)(
    "recovers only the right child's %s choice when returning to a stale profile",
    async (stage) => {
      const gate = deferred();
      const childA = {
        id: "child-a",
        settings: {
          voice_preferences: {
            voice_id: "local_north_truc_ly",
            updated_at: 1000,
            speed: 1,
          },
        },
      };
      const childB = {
        id: "child-b",
        settings: {
          voice_preferences: {
            voice_id: "local_central_ngoc_tran",
            updated_at: 3000,
            speed: 1.1,
          },
        },
      };
      hydrateTeacherVoiceFromChildProfile(childA);
      applyGlobalTeacherVoiceSelection({
        voiceId: selectedVoice,
        childId: childA.id,
        updatedAt: 2000,
        speed: 0.85,
        persistToBackend: () => gate.promise,
      });
      if (stage === "queued" || stage === "retried")
        gate.reject(new Error("Offline"));
      else if (stage === "saved") gate.resolve();
      await settle();
      hydrateTeacherVoiceFromChildProfile(childB);
      expect(getEffectiveVoiceId()).toBe("local_central_ngoc_tran");
      if (stage === "retried")
        expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(1);
      hydrateTeacherVoiceFromChildProfile(childA, { force: true });
      expect(getSpeechPreferences()).toMatchObject({
        voiceId: selectedVoice,
        speed: 0.85,
      });
      expect(getSpeechPreferencesMeta()).toMatchObject({
        childId: childA.id,
        updatedAt: 2000,
      });
      gate.resolve();
      await settle();
      hydrateTeacherVoiceFromChildProfile(childB);
      hydrateTeacherVoiceFromChildProfile({ id: childA.id, settings: {} });
      expect(getEffectiveVoiceId()).toBe(selectedVoice);
      // A newer server voice wins. An obsolete offline patch must not be resent.
      hydrateTeacherVoiceFromChildProfile({
        id: childA.id,
        settings: {
          voice_preferences: {
            voice_id: "local_north_ngoc_linh",
            updated_at: 2500,
          },
        },
      });
      expect(getEffectiveVoiceId()).toBe("local_north_ngoc_linh");
      expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(0);
      resetTeacherVoiceForActorSwitch();
      hydrateTeacherVoiceFromChildProfile(childA);
      expect(getEffectiveVoiceId()).toBe("local_north_truc_ly");
    },
  );

  it.each(["same voice", "no previous choice", "undated voice"] as const)(
    "compares timestamps only within the same profile when changing to another child with %s",
    (kind) => {
      const initial =
        kind === "same voice"
          ? "local_north_truc_ly"
          : "local_central_ngoc_tran";
      hydrateTeacherVoiceFromChildProfile({
        id: "first",
        settings: { voice_preferences: { voice_id: initial, updated_at: 300 } },
      });
      hydrateTeacherVoiceFromChildProfile({
        id: "second",
        settings:
          kind === "no previous choice"
            ? {}
            : {
                voice_preferences: {
                  voice_id: initial,
                  ...(kind === "same voice" ? { updated_at: 100 } : {}),
                },
              },
      });
      expect(getSpeechPreferencesMeta().childId).toBe("second");
      expect(getSpeechPreferencesMeta().updatedAt).toBe(
        kind === "same voice" ? 100 : 0,
      );
      hydrateTeacherVoiceFromChildProfile(
        {
          id: "second",
          settings: {
            voice_preferences: { voice_id: selectedVoice, updated_at: 200 },
          },
        },
        { force: true },
      );
      expect(getEffectiveVoiceId()).toBe(selectedVoice);
      expect(getSpeechPreferencesMeta().updatedAt).toBe(200);
    },
  );

  it("does not restore an earlier choice on a later selection with no server grant", async () => {
    applyGlobalTeacherVoiceSelection({
      voiceId: selectedVoice,
      childId: "first",
      persistToBackend: async () => {
        throw { status: 403 };
      },
    });
    await settle();
    hydrateTeacherVoiceFromChildProfile({ id: "other" });
    hydrateTeacherVoiceFromChildProfile({ id: "first" });
    expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
    expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(0);
  });

  it("accepts the last saved profile after a rejected write and a reload", async () => {
    const profile = {
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: "local_north_ngoc_linh",
          updated_at: 300,
        },
      },
    };
    hydrateTeacherVoiceFromChildProfile(profile);
    applyGlobalTeacherVoiceSelection({
      childId: profile.id,
      voiceId: selectedVoice,
      persistToBackend: async () => {
        throw { status: 403 };
      },
    });
    await settle();
    resetSpeechPreferencesCache();
    hydrateTeacherVoiceFromChildProfile(profile);
    expect(getEffectiveVoiceId()).toBe("local_north_ngoc_linh");
    expect(getSpeechPreferencesMeta().updatedAt).toBe(300);
    expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(0);
  });

  it("does not clear a later choice from another tab when an old save is refused", async () => {
    const pending = deferred();
    const old = applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: "local_north_ngoc_linh",
      persistToBackend: () => pending.promise,
    });
    selectInAnotherTab(old.updatedAt + 100, "one");
    pending.reject({ status: 403 });
    await settle();
    resetSpeechPreferencesCache();
    expect(getSpeechPreferencesMeta().globalSelectionUpdatedAt).toBe(
      old.updatedAt + 100,
    );
    expect(getEffectiveVoiceId()).toBe(selectedVoice);
  });

  it.each(["refusal", "conflict"] as const)(
    "preserves a more recent owner before a storage event and a late %s",
    async (result) => {
      const pending = deferred();
      const old = applyGlobalTeacherVoiceSelection({
        childId: "first",
        voiceId: "local_north_ngoc_linh",
        persistToBackend: async (_id, payload) => {
          await pending.promise;
          return {
            id: "first",
            settings: {
              voice_preferences: {
                ...payload,
                voice_id: "local_central_ngoc_tran",
                region: "central",
                updated_at: payload.updated_at + 100,
              },
            },
          };
        },
      });
      const stamp = old.updatedAt + 500;
      localStorage.setItem(
        SPEECH_PREFERENCES_STORAGE_KEY,
        JSON.stringify({
          voiceId: selectedVoice,
          speed: 1.1,
        }),
      );
      localStorage.setItem(
        SPEECH_PREFERENCES_META_STORAGE_KEY,
        JSON.stringify({
          childId: "second",
          updatedAt: stamp,
          globalSelectionUpdatedAt: stamp,
          gender: "male",
        }),
      );
      if (result === "refusal") pending.reject({ status: 403 });
      else pending.resolve();
      await settle();
      resetSpeechPreferencesCache();
      expect(getSpeechPreferencesMeta()).toMatchObject({
        childId: "second",
        globalSelectionUpdatedAt: stamp,
      });
      expect(getEffectiveVoiceId()).toBe(selectedVoice);
    },
  );

  it.each(["short", "phonics", "timed"] as const)(
    "never applies a pending voice switch to an old %s segment prepared before the new choice",
    async (kind) => {
      const id = "older-segment";
      const first = lockSessionVoice(id);
      applyGlobalTeacherVoiceSelection({ voiceId: selectedVoice });
      const server = installFetch();
      const options = { voiceId: first.voiceId, ephemeral: true };
      if (kind === "short")
        await createSpeechService().synthesize("Bé đọc", options);
      else if (kind === "phonics")
        await createSpeechService().synthesizePhonics!(
          [{ id: "step", spokenText: "bờ" }],
          options,
        );
      else
        await createVoiceStudioService().synthesizeTimed(
          ["Bé", "đọc"],
          options,
        );
      expect(
        new Headers(server.mock.calls[0][1]?.headers).has(
          "X-Voice-Lock-Update",
        ),
      ).toBe(false);
      expect(hasPendingSessionVoiceSwitch(id)).toBe(true);
      await request(kind);
      expect(
        new Headers(server.mock.calls[1][1]?.headers).get(
          "X-Voice-Lock-Update",
        ),
      ).toBe("1");
      expect(hasPendingSessionVoiceSwitch(id)).toBe(false);
    },
  );

  it.each(["short", "phonics", "timed"] as const)(
    "does not acknowledge a %s voice change on a malformed success response",
    async (kind) => {
      const id = "reading-malformed-response";
      lockSessionVoice(id);
      applyGlobalTeacherVoiceSelection({ voiceId: selectedVoice });
      const server = installFetch();
      server.mockResolvedValueOnce(Response.json({ audio_base64: "" }));
      await expect(request(kind)).rejects.toBeDefined();
      expect(hasPendingSessionVoiceSwitch(id)).toBe(true);
      await request(kind);
      expect(
        new Headers(server.mock.calls[1][1]?.headers).get(
          "X-Voice-Lock-Update",
        ),
      ).toBe("1");
      expect(hasPendingSessionVoiceSwitch(id)).toBe(false);
    },
  );

  it("ignores an old conflict even before the new tab choice is read by the UI", async () => {
    applyGlobalTeacherVoiceSelection({ voiceId: "local_north_ngoc_linh" });
    const original = lockSessionVoice("reading-other-tab");
    const gate = deferred();
    const server = installFetch();
    server.mockImplementationOnce(async () => {
      await gate.promise;
      return Response.json(
        { detail: { code: "SESSION_VOICE_LOCKED" } },
        { status: 409 },
      );
    });
    const originalRequest = request("short").catch((error: unknown) => error);
    await vi.waitFor(() => expect(server).toHaveBeenCalledOnce());
    selectInAnotherTab(Date.parse(original.lockedAt) + 1000);
    gate.resolve();
    await originalRequest;
    expect(server).toHaveBeenCalledOnce();
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
    expect(hasPendingSessionVoiceSwitch(original.sessionId)).toBe(true);
  });

  it("forgets the previous user's cached preference on a storage clear in another tab", () => {
    selectInAnotherTab(Date.now());
    expect(getSpeechPreferences().voiceId).toBe(selectedVoice);
    lockSessionVoice("reading-a");
    expect(getEffectiveVoiceId()).toBe(selectedVoice);
    localStorage.clear();
    window.dispatchEvent(
      new StorageEvent("storage", { key: null, storageArea: localStorage }),
    );
    expect(getSpeechPreferences().voiceId).toBeNull();
    expect(getActiveSessionVoiceLock()).toBeNull();
    expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
    expect(lockSessionVoice("reading-a").voiceId).toBe(DEFAULT_LOCAL_VOICE_ID);
  });

  it("retries a preference only once on simultaneous online and shell events", async () => {
    applyGlobalTeacherVoiceSelection({
      voiceId: selectedVoice,
      childId: "one",
      persistToBackend: async () => {
        throw new Error("Offline");
      },
    });
    await settle();
    const gate = deferred();
    const persist = vi.fn().mockReturnValue(gate.promise);
    const first = flushPendingTeacherVoicePersists(persist);
    const other = flushPendingTeacherVoicePersists(persist);
    gate.resolve();
    expect((await first) + (await other)).toBe(1);
    expect(persist).toHaveBeenCalledOnce();
  });

  it("never sends a superseded second item from an earlier batch", async () => {
    for (const childId of ["one", "two"]) {
      applyGlobalTeacherVoiceSelection({
        voiceId: selectedVoice,
        childId,
        persistToBackend: async () => {
          throw new Error("Offline");
        },
      });
    }
    await settle();
    const gate = deferred();
    const persist = vi
      .fn()
      .mockResolvedValue(undefined)
      .mockReturnValueOnce(gate.promise);
    const batch = flushPendingTeacherVoicePersists(persist);
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_ngoc_linh",
      childId: "two",
      persistToBackend: async () => {},
    });
    await settle();
    gate.resolve();
    expect(await batch).toBe(1);
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      "one",
      expect.objectContaining({ voice_id: selectedVoice }),
    );
  });

  it("retains the actual unbound choice if another profile is opened before flushing", async () => {
    applyGlobalTeacherVoiceSelection({ voiceId: selectedVoice, childId: null });
    hydrateTeacherVoiceFromChildProfile({ id: "one" });
    hydrateTeacherVoiceFromChildProfile({
      id: "two",
      settings: {
        voice_preferences: {
          voice_id: "local_north_ngoc_linh",
          updated_at: Date.now() + 1000,
        },
      },
    });
    const persist = vi.fn().mockResolvedValue(undefined);
    expect(await flushPendingTeacherVoicePersists(persist)).toBe(1);
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      "one",
      expect.objectContaining({ voice_id: selectedVoice }),
    );
  });

  it.each(["short", "phonics", "timed"] as const)(
    "retains the latest pending choice when an earlier %s confirmation arrives late",
    async (kind) => {
      const id = "reading-choice";
      lockSessionVoice(id);
      applyGlobalTeacherVoiceSelection({ voiceId: selectedVoice });
      const server = installFetch();
      const respond = server.getMockImplementation()!;
      const gate = deferred();
      server.mockImplementationOnce(async (url, init) => {
        await gate.promise;
        return respond(url, init);
      });
      const pending = request(kind);
      await vi.waitFor(() => expect(server).toHaveBeenCalledOnce());
      applyGlobalTeacherVoiceSelection({ voiceId: "local_north_ngoc_linh" });
      gate.resolve();
      await pending;
      expect(hasPendingSessionVoiceSwitch(id)).toBe(true);
      await request(kind);
      const init = server.mock.calls[1][1]!;
      expect(new Headers(init.headers).get("X-Voice-Lock-Update")).toBe("1");
      expect(JSON.parse(String(init.body)).voice_id).toBe(
        "local_north_ngoc_linh",
      );
      expect(hasPendingSessionVoiceSwitch(id)).toBe(false);
    },
  );

  it.each(["short", "phonics", "timed"] as const)(
    "does not replay a stale %s request to force an earlier speaker after a late conflict",
    async (kind) => {
      const id = "reading-conflict";
      applyGlobalTeacherVoiceSelection({ voiceId: selectedVoice });
      lockSessionVoice(id);
      const server = installFetch();
      const gate = deferred();
      server.mockImplementationOnce(async () => {
        await gate.promise;
        return Response.json(
          { detail: { code: "SESSION_VOICE_LOCKED" } },
          { status: 409 },
        );
      });
      const pending = request(kind).catch((error: unknown) => error);
      await vi.waitFor(() => expect(server).toHaveBeenCalledOnce());
      applyGlobalTeacherVoiceSelection({ voiceId: "local_north_ngoc_linh" });
      gate.resolve();
      await pending;
      expect(server).toHaveBeenCalledOnce();
      expect(hasPendingSessionVoiceSwitch(id)).toBe(true);
    },
  );

  it("keeps the latest session update pending after a late direct acknowledgement", async () => {
    const id = "reading-ui";
    lockSessionVoice(id);
    const old = deferred();
    applyGlobalTeacherVoiceSelection({
      voiceId: selectedVoice,
      syncActiveServerSessionLock: () => old.promise,
    });
    applyGlobalTeacherVoiceSelection({ voiceId: "local_north_ngoc_linh" });
    old.resolve();
    await settle();
    expect(hasPendingSessionVoiceSwitch(id)).toBe(true);
  });

  it("ignores obsolete notifications when the other tab already saved a newer choice", () => {
    selectInAnotherTab(Date.now());
    window.dispatchEvent(
      new StorageEvent("storage", {
        key: SPEECH_PREFERENCES_STORAGE_KEY,
        storageArea: window.localStorage,
        newValue: JSON.stringify({
          voiceId: "local_north_truc_ly",
          speed: 0.8,
        }),
      }),
    );
    expect(getEffectiveVoiceId()).toBe(selectedVoice);
    expect(getSpeechPreferences().speed).toBe(1.1);
  });

  it("does not resurrect an earlier failed save after the new choice succeeded", async () => {
    const old = deferred();
    applyGlobalTeacherVoiceSelection({
      voiceId: selectedVoice,
      childId: "one",
      persistToBackend: () => old.promise,
    });
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_ngoc_linh",
      childId: "one",
      persistToBackend: async () => {},
    });
    await settle();
    old.reject(new Error("Offline"));
    await settle();
    const persist = vi.fn().mockResolvedValue(undefined);
    expect(await flushPendingTeacherVoicePersists(persist)).toBe(0);
    expect(persist).not.toHaveBeenCalled();
  });

  it.each(["late success", "permanent error", "old flush"] as const)(
    "keeps a newer offline choice queued after %s",
    async (mode) => {
      const pending = deferred();
      const flush = mode === "old flush";
      applyGlobalTeacherVoiceSelection({
        voiceId: selectedVoice,
        childId: "one",
        persistToBackend: () =>
          flush ? Promise.reject(new Error("Offline")) : pending.promise,
      });
      await settle();
      const inFlight = flush
        ? flushPendingTeacherVoicePersists(() => pending.promise)
        : null;
      applyGlobalTeacherVoiceSelection({
        voiceId: "local_north_ngoc_linh",
        childId: "one",
        persistToBackend: async () => {
          throw new Error("Still offline");
        },
      });
      await settle();
      if (mode === "permanent error") pending.reject({ status: 403 });
      else pending.resolve();
      await inFlight;
      await settle();
      const persist = vi.fn().mockResolvedValue(undefined);
      expect(await flushPendingTeacherVoicePersists(persist)).toBe(1);
      expect(persist).toHaveBeenCalledExactlyOnceWith(
        "one",
        expect.objectContaining({ voice_id: "local_north_ngoc_linh" }),
      );
    },
  );

  it("leaves no delayed or unbound update behind on account change", async () => {
    const delayed = deferred();
    applyGlobalTeacherVoiceSelection({
      voiceId: selectedVoice,
      childId: "one",
      persistToBackend: () => delayed.promise,
    });
    applyGlobalTeacherVoiceSelection({
      voiceId: "local_north_ngoc_linh",
      childId: null,
    });
    hydrateTeacherVoiceFromChildProfile({ id: "two" });
    resetTeacherVoiceForActorSwitch();
    delayed.reject(new Error("Offline"));
    await settle();
    const persist = vi.fn().mockResolvedValue(undefined);
    expect(await flushPendingTeacherVoicePersists(persist)).toBe(0);
    expect(persist).not.toHaveBeenCalled();
  });

  it("abandons the rest of an offline batch after signing out", async () => {
    for (const childId of ["one", "two"]) {
      applyGlobalTeacherVoiceSelection({
        voiceId: selectedVoice,
        childId,
        persistToBackend: async () => {
          throw new Error("Offline");
        },
      });
    }
    await settle();
    const pending = deferred();
    const persist = vi
      .fn()
      .mockResolvedValue(undefined)
      .mockReturnValueOnce(pending.promise);
    const batch = flushPendingTeacherVoicePersists(persist);
    expect(persist).toHaveBeenCalledOnce();
    resetTeacherVoiceForActorSwitch();
    pending.resolve();
    await batch;
    expect(persist).toHaveBeenCalledOnce();
  });

  it.each(["short", "phonics", "timed"] as const)(
    "uses the other reader's own voice for %s even when their profile has an older stamp",
    async (kind) => {
      hydrateTeacherVoiceFromChildProfile({
        id: "first",
        settings: {
          voice_preferences: {
            voice_id: "local_central_ngoc_tran",
            speed: 0.85,
            updated_at: 300,
          },
        },
      });
      lockSessionVoice("reading-before-switch");
      selectInAnotherTab(52, "second");
      const fetch = installFetch();
      await request(kind);
      const init = fetch.mock.calls[0][1] as RequestInit;
      expect(JSON.parse(init.body as string)).toMatchObject({
        voice_id: selectedVoice,
        speed: 1.1,
      });
      expect(getActiveSessionVoiceLock()).toMatchObject({
        voiceId: selectedVoice,
        speed: 1.1,
      });
    },
  );

  it.each([0, 52, 300])(
    "rejects a stored session lock from a different profile after reload at revision %i",
    (stamp) => {
      hydrateTeacherVoiceFromChildProfile({
        id: "first",
        settings: {
          voice_preferences: {
            voice_id: "local_central_ngoc_tran",
            speed: 0.85,
            updated_at: 300,
          },
        },
      });
      lockSessionVoice("return-after-switch");
      selectInAnotherTab(stamp, "second");
      resetVoiceLockAndPolicyForTests();
      resetSpeechPreferencesCache();
      expect(lockSessionVoice("return-after-switch")).toMatchObject({
        voiceId: selectedVoice,
        speed: 1.1,
      });
    },
  );

  it("does not let a previous reader acknowledge an equal revision in another tab", () => {
    selectInAnotherTab(300, "first");
    const session = "equal-revision-on-switch";
    lockSessionVoice(session);
    const attempt = captureSessionVoiceSwitch(session, selectedVoice);
    selectInAnotherTab(300, "second");
    expect(attempt.approveRetry()).toBe(false);
    expect(hasPendingSessionVoiceSwitch(session)).toBe(false);
  });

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

  it("applies a newer profile revision received after opening the lesson even when both revisions predate this tab", async () => {
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: "local_north_ngoc_linh",
          updated_at: 100,
        },
      },
    });
    const first = lockSessionVoice("reading-before-storage");
    expect(first.voiceId).toBe("local_north_ngoc_linh");
    selectInAnotherTab(200, "one");
    expect(getActiveSessionVoiceLock()).toMatchObject({
      voiceId: selectedVoice,
      speed: 1.1,
    });
    expect(lockSessionVoice(first.sessionId).voiceId).toBe(selectedVoice);
    const persist = vi.fn().mockResolvedValue(undefined);
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      speed: 0.85,
      storedVoiceId: getSpeechPreferences().voiceId,
      persistToBackend: persist,
    });
    expect(persist).toHaveBeenCalledExactlyOnceWith(
      "one",
      expect.objectContaining({ voice_id: selectedVoice, speed: 0.85 }),
    );
    await settle();
  });

  it("keeps a saved reset to the default when a sibling opens a stale dashboard list", () => {
    const prior = {
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: "local_south_thuc_doan",
          updated_at: 100,
          speed: 1.1,
        },
      },
    };
    hydrateTeacherVoiceFromChildProfile(prior);
    lockSessionVoice("reset-from-other-tab");
    setVoicePolicyPreferences({ region: "north" });
    setSpeechPreferences({
      voiceId: null,
      speed: 0.9,
      gender: "female",
      childId: "one",
      updatedAt: 200,
      globalSelectionUpdatedAt: 200,
    });
    hydrateTeacherVoiceFromChildProfile({ id: "two" });
    hydrateTeacherVoiceFromChildProfile(prior);
    expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
    expect(getSpeechPreferences().speed).toBe(0.9);
    expect(getSpeechPreferencesMeta().updatedAt).toBe(200);
  });

  it.each([403, 422])(
    "never submits a refused voice again from a speed-only edit on the same child (%i)",
    async (status) => {
      lockSessionVoice("before-first-save");
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        speed: 1.1,
        persistToBackend: async () => {
          throw { status };
        },
      });
      await settle();
      hydrateTeacherVoiceFromChildProfile(
        { id: "one", settings: {} },
        { force: true },
      );
      expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
      expect(getActiveSessionVoiceLock()?.voiceId).toBe(DEFAULT_LOCAL_VOICE_ID);
      const persist = vi.fn().mockResolvedValue(undefined);
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        speed: 0.85,
        storedVoiceId: getSpeechPreferences().voiceId,
        persistToBackend: persist,
      });
      expect(persist).toHaveBeenCalledExactlyOnceWith(
        "one",
        expect.objectContaining({
          voice_id: DEFAULT_LOCAL_VOICE_ID,
          speed: 0.85,
        }),
      );
      await settle();
    },
  );

  it("restores the last confirmed selection after two superseding edits and a refusal", async () => {
    const prior = "local_central_ngoc_tran";
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: { voice_id: prior, speed: 0.9, updated_at: 100 },
      },
    });
    lockSessionVoice("confirmed-before-optimistic");
    const obsolete = deferred();
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      speed: 1.1,
      persistToBackend: () => obsolete.promise,
    });
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: "local_north_ngoc_linh",
      speed: 1,
      persistToBackend: async () => {
        throw { status: 422 };
      },
    });
    await settle();
    obsolete.resolve();
    await settle();
    expect(getActiveSessionVoiceLock()).toMatchObject({
      voiceId: prior,
      speed: 0.9,
    });
    expect(getSpeechPreferencesMeta().updatedAt).toBe(100);
    expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(0);
  });

  it("retains a confirmed choice if the next edit is refused while a sibling is reading", async () => {
    const pending = deferred();
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      speed: 1.1,
      persistToBackend: async () => {},
    });
    await settle();
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: "local_north_ngoc_linh",
      persistToBackend: () => pending.promise,
    });
    hydrateTeacherVoiceFromChildProfile({ id: "two" });
    pending.reject({ status: 403 });
    await settle();
    expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
    hydrateTeacherVoiceFromChildProfile({ id: "one", settings: {} });
    expect(getEffectiveVoiceId()).toBe(selectedVoice);
    expect(getSpeechPreferences().speed).toBe(1.1);
  });

  it.each([
    SPEECH_PREFERENCES_STORAGE_KEY,
    SPEECH_PREFERENCES_META_STORAGE_KEY,
  ])(
    "does not replace unreadable ownership data on a late reply for %s",
    async (key) => {
      const pending = deferred();
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        persistToBackend: () => pending.promise,
      });
      localStorage.setItem(key, "{invalid");
      pending.reject({ status: 403 });
      await settle();
      expect(localStorage.getItem(key)).toBe("{invalid");
    },
  );

  it("does not turn an out-of-range remote revision into a broken session date", () => {
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: selectedVoice,
          updated_at: Number.MAX_SAFE_INTEGER,
        },
      },
    });
    expect(getSpeechPreferencesMeta().updatedAt).toBe(0);
    lockSessionVoice("invalid-remote-stamp");
    selectInAnotherTab(200, "one");
    expect(getActiveSessionVoiceLock()?.speed).toBe(1.1);
  });

  it.each(["short", "phonics", "timed"] as const)(
    "restores %s after a sleeping tab missed the last of two refused selections",
    async (kind) => {
      const prior = "local_central_ngoc_tran";
      const id = "older-tab-rejected-twice";
      hydrateTeacherVoiceFromChildProfile({
        id: "one",
        settings: {
          voice_preferences: { voice_id: prior, speed: 0.85, updated_at: 100 },
        },
      });
      lockSessionVoice(id);
      const first = deferred(),
        second = deferred();
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        speed: 1.1,
        updatedAt: 200,
        persistToBackend: () => first.promise,
      });
      const asleep = Object.entries(sessionStorage);
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: "local_north_ngoc_linh",
        speed: 0.95,
        updatedAt: 300,
        persistToBackend: () => second.promise,
      });
      first.reject({ status: 422 });
      second.reject({ status: 422 });
      await settle();
      expect(getSpeechPreferencesMeta()).toMatchObject({
        globalSelectionUpdatedAt: 100,
        revertedSelectionAt: 300,
      });
      resetVoiceLockAndPolicyForTests();
      resetSpeechPreferencesCache();
      for (const [key, val] of asleep) sessionStorage.setItem(key, val);
      lockSessionVoice(id);
      const fetch = installFetch();
      await request(kind);
      expect(JSON.parse(fetch.mock.calls[0][1]?.body as string)).toMatchObject({
        voice_id: prior,
        speed: 0.85,
      });
      expect(getActiveSessionVoiceLock()).toMatchObject({
        voiceId: prior,
        speed: 0.85,
      });
    },
  );

  it.each(["short", "phonics", "timed"] as const)(
    "uses the highest verified server revision in %s regardless of response order",
    async (kind) => {
      const initial = "local_central_ngoc_tran",
        third = "local_north_ngoc_linh",
        confirmed = "local_central_quang_son";
      const fetch = installFetch();
      for (const order of ["new-device-first", "new-device-last"]) {
        resetVoiceLockAndPolicyForTests();
        resetSpeechPreferencesCache();
        localStorage.clear();
        sessionStorage.clear();
        hydrateTeacherVoiceFromChildProfile({
          id: "one",
          settings: {
            voice_preferences: {
              voice_id: initial,
              speed: 0.85,
              updated_at: 100,
            },
          },
        });
        lockSessionVoice("reading-during-edit");
        const first = deferred(),
          second = deferred();
        applyGlobalTeacherVoiceSelection({
          childId: "one",
          voiceId: selectedVoice,
          updatedAt: 200,
          persistToBackend: async (id) => {
            await first.promise;
            return {
              id,
              settings: {
                voice_preferences: {
                  voice_id: confirmed,
                  gender: "male",
                  region: "central",
                  speed: 1.1,
                  updated_at: 400,
                },
              },
            };
          },
        });
        applyGlobalTeacherVoiceSelection({
          childId: "one",
          voiceId: third,
          updatedAt: 300,
          persistToBackend: async (id, payload) => {
            await second.promise;
            return { id, settings: { voice_preferences: payload } };
          },
        });
        const early = order === "new-device-first" ? first : second;
        const late = early === first ? second : first;
        early.resolve();
        await settle();
        late.resolve();
        await settle();
        await request(kind);
        expect
          .soft(JSON.parse(fetch.mock.calls.at(-1)?.[1]?.body as string), order)
          .toMatchObject({ voice_id: confirmed, speed: 1.1 });
        expect
          .soft(getActiveSessionVoiceLock(), order)
          .toMatchObject({ voiceId: confirmed, speed: 1.1 });
        expect.soft(getSpeechPreferencesMeta().updatedAt, order).toBe(400);
        const persist = vi.fn().mockResolvedValue(undefined);
        applyGlobalTeacherVoiceSelection({
          childId: "one",
          speed: 0.9,
          persistToBackend: persist,
        });
        expect
          .soft(persist, order)
          .toHaveBeenCalledWith(
            "one",
            expect.objectContaining({ voice_id: confirmed, speed: 0.9 }),
          );
        await settle();
      }
    },
  );

  it.each([
    "sibling",
    "newer selection",
    "signed out",
    "unobserved change",
  ] as const)("keeps a verified late save away from a %s", async (mode) => {
    const first = deferred();
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      updatedAt: 200,
      persistToBackend: async (id) => {
        await first.promise;
        return {
          id,
          settings: {
            voice_preferences: {
              voice_id: "local_central_quang_son",
              gender: "male",
              region: "central",
              speed: 1.1,
              updated_at: 400,
            },
          },
        };
      },
    });
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: "local_north_ngoc_linh",
      updatedAt: 300,
      persistToBackend: async (id, payload) => ({
        id,
        settings: { voice_preferences: payload },
      }),
    });
    await settle();
    if (mode === "signed out") resetTeacherVoiceForActorSwitch();
    else if (mode === "unobserved change") {
      localStorage.setItem(
        SPEECH_PREFERENCES_STORAGE_KEY,
        JSON.stringify({ voiceId: selectedVoice, speed: 1.1 }),
      );
      localStorage.setItem(
        SPEECH_PREFERENCES_META_STORAGE_KEY,
        JSON.stringify({
          childId: "two",
          updatedAt: 50,
          globalSelectionUpdatedAt: 50,
          gender: "male",
        }),
      );
    } else
      selectInAnotherTab(
        mode === "sibling" ? 50 : 500,
        mode === "sibling" ? "two" : "one",
      );
    const before = [
      localStorage.getItem(SPEECH_PREFERENCES_STORAGE_KEY),
      localStorage.getItem(SPEECH_PREFERENCES_META_STORAGE_KEY),
    ];
    first.resolve();
    await settle();
    expect([
      localStorage.getItem(SPEECH_PREFERENCES_STORAGE_KEY),
      localStorage.getItem(SPEECH_PREFERENCES_META_STORAGE_KEY),
    ]).toEqual(before);
  });

  it("retires the rejected revision in another tab without discarding a newer lock", async () => {
    const prior = "local_central_ngoc_tran";
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: { voice_id: prior, speed: 0.9, updated_at: 100 },
      },
    });
    const rejected = deferred();
    lockSessionVoice("other-tab-prior-voice");
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      speed: 1.1,
      updatedAt: 200,
      persistToBackend: () => rejected.promise,
    });
    const otherTab = Object.entries(sessionStorage);
    rejected.reject({ status: 403 });
    await settle();
    // This tab last observed the optimistic revision and has now reloaded.
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    for (const [key, value] of otherTab) sessionStorage.setItem(key, value);
    expect(lockSessionVoice("other-tab-prior-voice")).toMatchObject({
      voiceId: prior,
      speed: 0.9,
    });
    selectInAnotherTab(250, "one");
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
    selectInAnotherTab(150, "one");
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
  });

  it("restores the saved speaker after an offline edit is refused on reload without sending rollback data", async () => {
    const key = "viread.pending-voice-persist.v1";
    const prior = "local_central_ngoc_tran";
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: prior,
          gender: "female",
          region: "central",
          speed: 0.85,
          updated_at: 100,
        },
      },
    });
    const offline = vi.fn().mockRejectedValue(new Error("Offline"));
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      speed: 1.1,
      updatedAt: 200,
      persistToBackend: offline,
    });
    await settle();
    const pending = localStorage.getItem(key);
    expect(pending).not.toBeNull();
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    localStorage.setItem(key, pending!);
    lockSessionVoice("reloaded-while-offline");
    const reject = vi.fn().mockRejectedValue({ status: 422 });
    expect(await flushPendingTeacherVoicePersists(reject)).toBe(0);
    expect(reject).toHaveBeenCalledExactlyOnceWith(
      "one",
      offline.mock.calls[0][1],
    );
    expect(reject.mock.calls[0][1]).not.toHaveProperty("previous");
    expect(localStorage.getItem(key)).toBeNull();
    expect(getActiveSessionVoiceLock()).toMatchObject({
      voiceId: prior,
      speed: 0.85,
    });
    expect(getSpeechPreferencesMeta().updatedAt).toBe(100);
  });

  it("does not carry the pending rollback into another account or send it on retry", async () => {
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: "local_central_ngoc_tran",
          gender: "female",
          region: "central",
          speed: 0.85,
          updated_at: 100,
        },
      },
    });
    const gate = deferred();
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      speed: 1.1,
      updatedAt: 200,
      persistToBackend: async (id, payload) => {
        await gate.promise;
        return { id, settings: { voice_preferences: payload } };
      },
    });
    resetTeacherVoiceForActorSwitch();
    hydrateTeacherVoiceFromChildProfile({
      id: "other",
      settings: {
        voice_preferences: {
          voice_id: "local_central_quang_son",
          gender: "male",
          region: "central",
          speed: 0.9,
          updated_at: 50,
        },
      },
    });
    gate.resolve();
    await settle();
    expect(getEffectiveVoiceId()).toBe("local_central_quang_son");
    expect(getSpeechPreferencesMeta().childId).toBe("other");
    expect(localStorage.getItem("viread.pending-voice-persist.v1")).toBeNull();
    expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(0);
  });

  it("adopts a server winner at the same revision in a second reader tab", async () => {
    const savedVoice = "local_central_ngoc_tran";
    const pending = deferred();
    lockSessionVoice("tied-revision");
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      voiceId: selectedVoice,
      speed: 1.1,
      updatedAt: 200,
      persistToBackend: async () => {
        await pending.promise;
        return {
          id: "one",
          settings: {
            voice_preferences: {
              voice_id: savedVoice,
              gender: "female",
              region: "central",
              speed: 0.85,
              updated_at: 200,
            },
          },
        };
      },
    });
    const otherTab = Object.entries(sessionStorage);
    pending.resolve();
    await settle();
    expect(getSpeechPreferences().voiceId).toBe(savedVoice);
    resetVoiceLockAndPolicyForTests();
    resetSpeechPreferencesCache();
    for (const [key, value] of otherTab) sessionStorage.setItem(key, value);
    expect(lockSessionVoice("tied-revision")).toMatchObject({
      voiceId: savedVoice,
      speed: 0.85,
    });
    expect(getEffectiveVoiceId()).toBe(savedVoice);
    expect(getActiveSessionVoiceLock()).toBe(getActiveSessionVoiceLock());
    const save = vi.fn().mockResolvedValue(undefined);
    applyGlobalTeacherVoiceSelection({
      childId: "one",
      speed: 1,
      persistToBackend: save,
    });
    expect(save).toHaveBeenCalledWith(
      "one",
      expect.objectContaining({ voice_id: savedVoice, speed: 1 }),
    );
    await settle();
  });

  it("binds a first-time reader to a profile without manufacturing a choice or a save", async () => {
    hydrateTeacherVoiceFromChildProfile({ id: "one", settings: {} });
    expect(getSpeechPreferencesMeta()).toMatchObject({
      childId: "one",
      updatedAt: 0,
      globalSelectionUpdatedAt: 0,
    });
    expect(Date.parse(lockSessionVoice("first-book").lockedAt)).toBe(0);
    expect(await flushPendingTeacherVoicePersists(async () => {})).toBe(0);
  });

  it.each([
    "saved-first",
    "rejected-first",
    "refused-event-late",
    "first-selection-late",
  ])(
    "retains the server acknowledgment across separate tabs (%s)",
    async (order) => {
      const prior = "local_north_truc_ly";
      const first = deferred(),
        second = deferred();
      const fakeStorageEvent = () =>
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: SPEECH_PREFERENCES_META_STORAGE_KEY,
            newValue: localStorage.getItem(SPEECH_PREFERENCES_META_STORAGE_KEY),
          }),
        );
      hydrateTeacherVoiceFromChildProfile({
        id: "one",
        settings:
          order === "first-selection-late"
            ? {}
            : {
                voice_preferences: {
                  voice_id: prior,
                  gender: "female",
                  region: "north",
                  speed: 1,
                  updated_at: 100,
                },
              },
      });
      // Two module instances share Web Storage, each has its own in-flight network writes.
      vi.resetModules();
      const tab = await import("@/lib/reading/session-voice-lock");
      tab.lockSessionVoice("other-tab-in-progress");
      const savedAt = Date.now() + 1;
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        speed: 1.1,
        updatedAt: savedAt,
        persistToBackend: async (id, payload) => {
          await first.promise;
          return { id, settings: { voice_preferences: payload } };
        },
      });
      fakeStorageEvent();
      expect(tab.getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
      tab.applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: "local_central_ngoc_tran",
        speed: 0.85,
        updatedAt: savedAt + 1,
        persistToBackend: () => second.promise,
      });
      fakeStorageEvent();
      if (order === "saved-first") {
        first.resolve();
        await settle();
        fakeStorageEvent();
        expect(tab.getEffectiveVoiceId()).toBe("local_central_ngoc_tran");
        second.reject({ status: 422 });
      } else {
        second.reject({ status: 422 });
        await settle();
        if (order === "rejected-first") fakeStorageEvent();
        first.resolve();
      }
      await settle();
      fakeStorageEvent();
      expect(tab.getActiveSessionVoiceLock()).toMatchObject({
        voiceId: selectedVoice,
        speed: 1.1,
      });
      expect(getEffectiveVoiceId()).toBe(selectedVoice);
      expect(getSpeechPreferencesMeta().updatedAt).toBe(savedAt);
      expect(await tab.flushPendingTeacherVoicePersists(async () => {})).toBe(
        0,
      );
      tab.resetVoiceLockAndPolicyForTests();
    },
  );

  it("keeps the newer revision when two tabs select exactly the same settings", () => {
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: selectedVoice,
          speed: 1.1,
          updated_at: 100,
        },
      },
    });
    lockSessionVoice("unchanged-voice");
    selectInAnotherTab(300, "one");
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
    expect(hasPendingSessionVoiceSwitch("unchanged-voice")).toBe(false);
    setSpeechPreferences({
      voiceId: "local_north_ngoc_linh",
      speed: 0.85,
      childId: "one",
      updatedAt: 200,
      globalSelectionUpdatedAt: 200,
    });
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(selectedVoice);
  });

  it("does not treat permission-restricted storage as a different speaker", async () => {
    hydrateTeacherVoiceFromChildProfile({
      id: "one",
      settings: {
        voice_preferences: {
          voice_id: "local_central_ngoc_tran",
          updated_at: 100,
        },
      },
    });
    const getItem = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("Blocked", "SecurityError");
      });
    try {
      const pending = deferred();
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        persistToBackend: () => pending.promise,
      });
      pending.reject({ status: 422 });
      await settle();
      expect(getEffectiveVoiceId()).toBe("local_central_ngoc_tran");
    } finally {
      getItem.mockRestore();
    }
  });

  it.each(["earlier ack", "late ack"] as const)(
    "keeps a confirmed intermediate voice after the newest edit is refused (%s)",
    async (order) => {
      const prior = "local_central_ngoc_tran";
      const newest = "local_north_ngoc_linh";
      hydrateTeacherVoiceFromChildProfile({
        id: "one",
        settings: { voice_preferences: { voice_id: prior, updated_at: 100 } },
      });
      lockSessionVoice("during-two-edits");
      const first = deferred(),
        second = deferred();
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        speed: 1.1,
        updatedAt: 200,
        persistToBackend: async (id, payload) => {
          await first.promise;
          return { id, settings: { voice_preferences: payload } };
        },
      });
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: newest,
        speed: 0.95,
        updatedAt: 300,
        persistToBackend: () => second.promise,
      });
      if (order === "earlier ack") {
        first.resolve();
        await settle();
        expect(getEffectiveVoiceId()).toBe(newest);
        expect(getSpeechPreferencesMeta().updatedAt).toBe(300);
      }
      second.reject({ status: 422 });
      await settle();
      if (order === "late ack") {
        first.resolve();
        await settle();
      }
      expect(getActiveSessionVoiceLock()).toMatchObject({
        voiceId: selectedVoice,
        speed: 1.1,
      });
      expect(getSpeechPreferencesMeta().updatedAt).toBe(200);
      const persist = vi.fn().mockResolvedValue(undefined);
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        speed: 0.85,
        persistToBackend: persist,
      });
      expect(persist).toHaveBeenCalledExactlyOnceWith(
        "one",
        expect.objectContaining({ voice_id: selectedVoice, speed: 0.85 }),
      );
      await settle();
    },
  );

  it.each([0, undefined])(
    "preserves a confirmed legacy voice on a refused edit when its revision is %s",
    async (updated_at) => {
      const accepted = "local_central_ngoc_tran";
      hydrateTeacherVoiceFromChildProfile({
        id: "one",
        settings: {
          voice_preferences: { voice_id: accepted, speed: 0.8, updated_at },
        },
      });
      lockSessionVoice("confirmed-without-clock");
      applyGlobalTeacherVoiceSelection({
        childId: "one",
        voiceId: selectedVoice,
        persistToBackend: async () => {
          throw { status: 422 };
        },
      });
      await settle();
      expect(getActiveSessionVoiceLock()).toMatchObject({
        voiceId: accepted,
        speed: 0.8,
      });
      expect(getSpeechPreferencesMeta().updatedAt).toBe(0);
    },
  );

  it("preserves a session lock when a stale cross-tab update arrives", () => {
    const original = lockSessionVoice("real-reading-session");
    selectInAnotherTab(Date.parse(original.lockedAt) - 1000);
    expect(getActiveSessionVoiceLock()?.voiceId).toBe(original.voiceId);
    expect(hasPendingSessionVoiceSwitch(original.sessionId)).toBe(false);
  });
});
