import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  LocalSegmentSpeechRecognition,
  type SegmentSpeechEvent,
  warmLocalSpeechResources,
} from "@/lib/reading/local-segment-speech-recognition";
import { buildStructuredPageTtsScript } from "@/lib/reading/ocr-text-reflow";
import { generateSpokenPhonicsGuide } from "@/lib/reading/phonics-spelling";
import {
  adaptTextToTeacherPersona,
  DEFAULT_LOCAL_VOICE_ID,
  getCurrentTeacherPronoun,
  getEffectiveVoiceId,
  getSessionVoiceLock,
  lockSessionVoice,
  resetVoiceLockAndPolicyForTests,
  syncActiveChildVoiceProfile,
  updateGlobalVoiceSelection,
} from "@/lib/reading/session-voice-lock";
import {
  resetSpeechPreferencesCache,
  setSpeechPreferences,
} from "@/lib/reading/speech-preferences";
import {
  resetTtsPlaybackCachesForTests,
  TtsPlayback,
} from "@/lib/reading/tts-playback";
import { VOICE_PROMPTS } from "@/lib/reading/word-practice-engine";
import type { ReadingPageDTO } from "@/types/reading";

describe("Voice Core Sync, Split-Brain Prevention, Prosody & Unprompted STT", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
    resetSpeechPreferencesCache();
    resetVoiceLockAndPolicyForTests();
    resetTtsPlaybackCachesForTests();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("propagates voice changes synchronously across ALL memoryLocks and sessionStorage locks and dispatches viread:voice-lock-changed", () => {
    const bookALock = lockSessionVoice("session-book-a");
    expect(bookALock.voiceId).toBe(DEFAULT_LOCAL_VOICE_ID);

    // Simulate a persisted lock from an earlier screen/reload in sessionStorage
    window.sessionStorage.setItem(
      "viread:voice-lock:quiz_123",
      JSON.stringify({
        sessionId: "quiz_123",
        provider: "local",
        voiceId: "local_north_truc_ly",
        region: "north",
        modelVersion: "vieneu-v3-turbo-onnx-fp32-3.8.5",
        speed: 0.9,
        lockedAt: "2026-11-29T00:00:00Z",
      }),
    );

    const events: Event[] = [];
    const onLockChanged = (ev: Event) => events.push(ev);
    window.addEventListener("viread:voice-lock-changed", onLockChanged);

    try {
      updateGlobalVoiceSelection({
        voiceId: "local_central_quang_son",
        speed: 1.05,
      });

      expect(getSessionVoiceLock("session-book-a")).toMatchObject({
        voiceId: "local_central_quang_son",
        region: "central",
        gender: "male",
        speed: 1.05,
      });
      expect(getSessionVoiceLock("quiz_123")).toMatchObject({
        voiceId: "local_central_quang_son",
        region: "central",
        gender: "male",
        speed: 1.05,
      });
      expect(events.length).toBeGreaterThanOrEqual(1);

      // SPLIT-BRAIN FIX: Resetting voiceId to null ("Dùng giọng mặc định") without an explicit region
      // resolves consistently back to DEFAULT_LOCAL_VOICE_ID (local_north_truc_ly, region: "north")!
      updateGlobalVoiceSelection({ voiceId: null });
      expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
      expect(getSessionVoiceLock("session-book-a")).toMatchObject({
        voiceId: DEFAULT_LOCAL_VOICE_ID,
        region: "north",
        gender: "female",
      });
    } finally {
      window.removeEventListener("viread:voice-lock-changed", onLockChanged);
    }
  });

  it("syncs per-child voice profile from backend child.settings.voice (snake_case & camelCase)", () => {
    syncActiveChildVoiceProfile("child-alpha", {
      voice: {
        voice_id: "local_south_thuc_doan",
        speed: 0.85,
        region: "south",
        provider_mode: "local_only",
        allow_google_tts: false,
        allow_google_stt: false,
      },
    });

    expect(getEffectiveVoiceId()).toBe("local_south_thuc_doan");
    const lock = lockSessionVoice("picdesc_child-alpha");
    expect(lock).toMatchObject({
      voiceId: "local_south_thuc_doan",
      region: "south",
      speed: 0.85,
    });
  });

  it("adapts teacher persona self-references to Thầy while NEVER corrupting character/family nouns ('cô giáo', 'cô Tấm', 'cô bé', 'cô tiên', 'cô chú', 'cô bác', 'cô dì')", () => {
    setSpeechPreferences({ voiceId: "local_central_quang_son", speed: 0.95 });
    expect(getCurrentTeacherPronoun()).toBe("Thầy");
    expect(getCurrentTeacherPronoun("local_north_truc_ly")).toBe("Cô");

    const tutorFeedback = adaptTextToTeacherPersona(
      "Cô khen con! Máy chưa nghe rõ, con đọc lại cùng cô nhé.",
      "local_central_quang_son",
    );
    expect(tutorFeedback).toBe(
      "Thầy khen con! Thầy chưa nghe rõ, con đọc lại cùng thầy nhé.",
    );

    const protectedScene = adaptTextToTeacherPersona(
      "Trong tranh có cô giáo, cô Tấm, cô bé, cô tiên, cô chú, cô bác và cô dì. Cô khen con miêu tả rất hay!",
      "local_central_quang_son",
    );
    expect(protectedScene).toContain("cô giáo");
    expect(protectedScene).toContain("cô Tấm");
    expect(protectedScene).toContain("cô bé");
    expect(protectedScene).toContain("cô tiên");
    expect(protectedScene).toContain("cô chú");
    expect(protectedScene).toContain("cô bác");
    expect(protectedScene).toContain("cô dì");
    expect(protectedScene).toContain("Thầy khen con miêu tả rất hay!");

    expect(VOICE_PROMPTS.retryGentle("mắt")).toContain("Thầy chưa nghe rõ");
  });

  it("maps Vietnamese letters ă -> 'á', â -> 'ớ', đ -> 'đờ' in generateSpokenPhonicsGuide", () => {
    const matGuide = generateSpokenPhonicsGuide("mắt", "female");
    expect(matGuide).toContain("á... tờ... ắt");

    const canGuide = generateSpokenPhonicsGuide("cân", "male");
    expect(canGuide).toContain("ớ... nờ... ân");
    expect(canGuide).toContain("thầy");

    const datGuide = generateSpokenPhonicsGuide("đất", "female");
    expect(datGuide).toContain("ớ... tờ... ất");
    expect(datGuide).toContain("đờ");
  });

  it("preserves title & poetry line breaks and exact wordIndices in buildStructuredPageTtsScript", () => {
    const tokens = [
      ["BÀI", "THƠ"],
      ["Con", "cò", "bé", "bé"],
      ["Nó", "đậu", "cành", "tre"],
      ["Đi", "không", "hỏi", "mẹ"],
    ];
    let idx = 0;
    const words = tokens.flatMap((line, lineIdx) =>
      line.map((text, pos) => ({
        word_id: `w-${idx}`,
        word_index: idx++,
        line_index: lineIdx,
        text,
        bbox: [
          0.1 + pos * 0.1,
          lineIdx === 0 ? 0.08 : 0.2 + (lineIdx - 1) * 0.055,
          0.08,
          0.04,
        ] as [number, number, number, number],
      })),
    );
    const page: ReadingPageDTO = {
      page_id: "p-1",
      page_revision_id: "r-1",
      page_number: 1,
      confidence: 0.99,
      width: 800,
      height: 1000,
      image_url: null,
      text: tokens.map((l) => l.join(" ")).join("\n"),
      words,
    };

    const script = buildStructuredPageTtsScript(page);
    expect(script.mode).toBe("poetry");
    expect(script.structuredText).toContain("BÀI THƠ\n\nCon cò bé bé\nNó đậu cành tre");
    expect(script.words).toHaveLength(14);
    expect(script.sentences.flatMap((s) => s.wordIndices)).toEqual(
      Array.from({ length: 14 }, (_, i) => i),
    );
  });

  it("throws InvalidStateError synchronously for an ended MediaStreamTrack and surfaces WS confidence + unprompted", async () => {
    const getUserMedia = vi.fn();
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia },
    });
    warmLocalSpeechResources();
    expect(getUserMedia).not.toHaveBeenCalled();

    const rec = new LocalSegmentSpeechRecognition(
      { synthesize: vi.fn(), transcribe: vi.fn() },
      () => ({ sessionId: "s-1", pageId: "p-1" }),
    );
    const endedTrack = { readyState: "ended" } as unknown as MediaStreamTrack;
    expect(() => rec.start(endedTrack)).toThrowError(/ended/i);
    try {
      rec.start(endedTrack);
    } catch (err) {
      expect((err as DOMException).name).toBe("InvalidStateError");
    }

    // Verify spontaneous WS final surfaces real confidence & lastFinalUnprompted
    class FakeWs {
      static instances: FakeWs[] = [];
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      send = vi.fn();
      close = vi.fn();
      constructor() {
        FakeWs.instances.push(this);
      }
    }
    vi.stubGlobal("WebSocket", FakeWs);
    vi.stubGlobal(
      "AudioContext",
      class {
        state = "running";
        sampleRate = 16_000;
        destination = {};
        createMediaStreamSource = () => ({ connect: vi.fn(), disconnect: vi.fn() });
        createGain = () => ({ gain: { value: 0 }, connect: vi.fn() });
        createScriptProcessor = () => ({
          connect: vi.fn(),
          disconnect: vi.fn(),
          onaudioprocess: null,
        });
        close = vi.fn(async () => undefined);
      },
    );

    const liveTrack = {
      readyState: "live",
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      stop: vi.fn(),
    } as unknown as MediaStreamTrack;
    vi.stubGlobal(
      "MediaStream",
      class {
        getAudioTracks = () => [liveTrack];
        getTracks = () => [liveTrack];
      },
    );

    const wsRec = new LocalSegmentSpeechRecognition(
      { synthesize: vi.fn(), transcribe: vi.fn() },
      () => ({ sessionId: "s-ws", pageId: "p-ws" }),
      async () => ({ wsUrl: "ws://127.0.0.1:8000/voice/stt-stream", token: "tok" }),
    );
    const events: SegmentSpeechEvent[] = [];
    wsRec.onresult = (ev) => events.push(ev);
    wsRec.start(liveTrack);

    await vi.waitFor(() => expect(FakeWs.instances.length).toBe(1));
    const ws = FakeWs.instances[0];
    ws.onopen?.();
    ws.onmessage?.({ data: JSON.stringify({ type: "ready", unprompted: true }) });
    ws.onmessage?.({
      data: JSON.stringify({
        type: "final",
        text: "mắt sáng",
        confidence: 0.94,
        unprompted: true,
      }),
    });

    expect(events).toHaveLength(1);
    expect(events[0].results[0][0]).toEqual({
      transcript: "mắt sáng",
      confidence: 0.94,
    });
    expect(events[0].results[0].unprompted).toBe(true);
    expect(wsRec.lastFinalUnprompted).toBe(true);
    wsRec.abort();
  });

  it("never reverts a newer local voice choice when stale child.settings.voice re-syncs, adopts newer remote updates, and isolates child switches", () => {
    const staleBackendSettings = {
      voice: {
        voice_id: "local_north_truc_ly",
        speed: 0.9,
        region: "north",
        updated_at: 1_000,
      },
    };
    syncActiveChildVoiceProfile("child-alpha", staleBackendSettings);
    expect(getEffectiveVoiceId()).toBe("local_north_truc_ly");

    // User switches to Thầy Quang Sơn on DifficultWordsScreen / ReadingScreen
    updateGlobalVoiceSelection({
      voiceId: "local_central_quang_son",
      speed: 1.0,
    });
    expect(getEffectiveVoiceId()).toBe("local_central_quang_son");

    // Sub-panel (e.g. DifficultWordPracticePanel / Round 2 of SentenceShooter) mounts
    // immediately with the pre-PATCH stale `child.settings` snapshot:
    syncActiveChildVoiceProfile("child-alpha", staleBackendSettings);
    expect(getEffectiveVoiceId()).toBe("local_central_quang_son");
    expect(lockSessionVoice("practice_child-alpha", { forceUpdate: true })).toMatchObject({
      voiceId: "local_central_quang_son",
      region: "central",
      gender: "male",
      speed: 1.0,
    });

    // A genuinely newer update from another device (higher updated_at) DOES hydrate:
    const newerRemoteTs = Date.now() + 60_000;
    syncActiveChildVoiceProfile("child-alpha", {
      voice: {
        voice_id: "local_south_thuc_doan",
        speed: 0.85,
        region: "south",
        updated_at: newerRemoteTs,
      },
    });
    expect(getEffectiveVoiceId()).toBe("local_south_thuc_doan");

    // Switching to a brand-new child-beta with no saved profile resets cleanly to default:
    syncActiveChildVoiceProfile("child-beta", {});
    expect(getEffectiveVoiceId()).toBe(DEFAULT_LOCAL_VOICE_ID);
  });

  it("prioritizes foreground TTS synthesis ahead of queued speculative prefetches and shares prefetched audio across TtsPlayback instances", async () => {
    const callOrder: string[] = [];
    const makeWavBlob = () =>
      new Blob([new Uint8Array(64)], { type: "audio/wav" });

    class InstantAudio {
      src = "";
      volume = 1;
      playbackRate = 1;
      defaultPlaybackRate = 1;
      preservesPitch = true;
      currentTime = 0;
      duration = 0.25;
      paused = true;
      ended = false;
      onloadedmetadata: (() => void) | null = null;
      ontimeupdate: (() => void) | null = null;
      onended: (() => void) | null = null;
      onerror: (() => void) | null = null;
      play = vi.fn(async () => {
        this.paused = false;
        queueMicrotask(() => {
          this.ended = true;
          this.paused = true;
          this.onended?.();
        });
      });
      pause = vi.fn(() => {
        this.paused = true;
      });
    }
    vi.stubGlobal("Audio", InstantAudio);
    if (!URL.createObjectURL) {
      URL.createObjectURL = () => "blob:test";
      URL.revokeObjectURL = () => undefined;
    } else {
      vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
      vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => undefined);
    }

    const synthesize = vi.fn(async (text: string) => {
      callOrder.push(text);
      await new Promise((r) => setTimeout(r, text === "Speculative 1" ? 35 : 5));
      return makeWavBlob();
    });
    const studio = {
      listVoices: vi.fn(),
      synthesizeTimed: vi.fn(),
    };

    const playerA = new TtsPlayback(
      { synthesize, transcribe: vi.fn() },
      studio,
    );

    // Fire 3 speculative prefetches simultaneously, then immediately trigger foreground play()
    const p1 = playerA.prefetch("Speculative 1");
    const p2 = playerA.prefetch("Speculative 2");
    const p3 = playerA.prefetch("Speculative 3");
    await new Promise((r) => setTimeout(r, 5));
    await playerA.play("Foreground Priority");
    await Promise.all([p1, p2, p3]);

    // Speculative 1 was already in flight, then Foreground Priority jumped ahead of Speculative 2 & 3!
    expect(callOrder.indexOf("Foreground Priority")).toBeLessThan(
      callOrder.indexOf("Speculative 2"),
    );
    expect(callOrder.indexOf("Foreground Priority")).toBeLessThan(
      callOrder.indexOf("Speculative 3"),
    );

    // Second screen's TtsPlayback instance replays prefetched "Speculative 2" from sharedPrefetchShortCache with 0 extra HTTP calls!
    const callsBeforeReplay = synthesize.mock.calls.length;
    const playerB = new TtsPlayback(
      { synthesize, transcribe: vi.fn() },
      studio,
    );
    await playerB.play("Speculative 2");
    expect(synthesize.mock.calls.length).toBe(callsBeforeReplay);

    playerA.dispose();
    playerB.dispose();
  });

  it("opens WebSocket STT immediately in parallel on start() before getUserMedia resolves and closes cleanly if mic permission is denied", async () => {
    let rejectMic!: (err: Error) => void;
    const getUserMedia = vi.fn(
      () =>
        new Promise<MediaStream>((_resolve, reject) => {
          rejectMic = reject;
        }),
    );
    vi.stubGlobal("navigator", {
      mediaDevices: { getUserMedia },
    });

    class ParallelWs {
      static instances: ParallelWs[] = [];
      static OPEN = 1;
      readyState = 1;
      binaryType = "arraybuffer";
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onerror: (() => void) | null = null;
      onclose: ((ev: { code: number }) => void) | null = null;
      send = vi.fn();
      close = vi.fn(() => {
        this.readyState = 3;
      });
      constructor() {
        ParallelWs.instances.push(this);
      }
    }
    vi.stubGlobal("WebSocket", ParallelWs);

    const rec = new LocalSegmentSpeechRecognition(
      { synthesize: vi.fn(), transcribe: vi.fn() },
      () => ({ sessionId: "s-parallel", pageId: "p-parallel" }),
      async () => ({ wsUrl: "ws://127.0.0.1:8000/voice/stt-stream", token: "tok" }),
    );
    const errors: string[] = [];
    rec.onerror = (ev) => {
      if (ev.error) errors.push(ev.error);
    };
    rec.start();

    // WS opens IMMEDIATELY while getUserMedia is still pending -> 0ms WS handshake latency!
    await vi.waitFor(() => {
      expect(ParallelWs.instances.length).toBe(1);
    });
    const ws = ParallelWs.instances[0];
    ws.onopen?.();
    expect(ws.send).toHaveBeenCalledTimes(1);

    // If getUserMedia is subsequently denied, WS is closed cleanly with zero socket leak!
    const denied = new Error("not-allowed");
    denied.name = "NotAllowedError";
    rejectMic(denied);
    await vi.waitFor(() => {
      expect(errors).toContain("not-allowed");
      expect(ws.close).toHaveBeenCalled();
    });
  });
});
