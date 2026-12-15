import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { SpeechService } from "@/lib/api/speech-service";
import {
  BrowserWasmSttClient,
  getBrowserWasmSttClient,
  resetBrowserWasmSttForTests,
} from "@/lib/reading/browser-wasm-stt";
import {
  encodeFloat32ToWav16kBlob,
  LocalSegmentSpeechRecognition,
  resetLocalSttEmergencyStateForTests,
} from "@/lib/reading/local-segment-speech-recognition";
import {
  resetVoiceEngineStatus,
  setCachedVoiceEngineHealth,
} from "@/lib/reading/voice-engine-status";
import {
  PHRASE_CAPTURE_CONFIG,
  SHORT_WORD_CAPTURE_CONFIG,
  shouldAutoStopShortWordCapture,
} from "@/lib/reading/word-practice-engine";

const MODEL_SPEC_SIZES: Record<string, number> = {
  "encoder.int8.onnx": 27699063,
  "decoder.onnx": 5165084,
  "joiner.int8.onnx": 1033417,
  "tokens.txt": 23238,
};

const MODEL_SPEC_HASHES: Record<string, string> = {
  "encoder.int8.onnx":
    "8ef5286dd427eb108055c2ddc1982aa31e544706072d5ea228729292dacade68",
  "decoder.onnx":
    "cf2aa385b82c9d5d40cd29c3188af52d0249b3b78f0d4b7eb84ad502d50c7e7f",
  "joiner.int8.onnx":
    "7311d2e17b810ecea515d79c71cc4668af8759256a06fa01d27047772320c821",
  "tokens.txt":
    "ca8171f8bbd516c050b627582f2125c8f5f1f6ed967ab41b0fa9aae2cf61b492",
};

function makeVoicedSine(
  samplesCount: number,
  sampleRate = 16_000,
  amp = 0.08,
): Float32Array {
  const out = new Float32Array(samplesCount);
  for (let i = 0; i < samplesCount; i += 1) {
    out[i] = amp * Math.sin((2 * Math.PI * 300 * i) / sampleRate);
  }
  return out;
}

function loadSherpaWorkerHarness(options?: { throwOnGreedyInit?: boolean }) {
  const workerSrc = fs.readFileSync(
    path.resolve(__dirname, "../../public/workers/sherpa-stt-worker.js"),
    "utf8",
  );
  const posted: Array<Record<string, unknown>> = [];
  const initConfigs: Array<Record<string, unknown>> = [];
  const decodeCalls: Array<{
    decodingMethod: string;
    maxActivePaths?: number;
    sampleCount: number;
    sampleRate: number;
  }> = [];
  const freedRecognizers: string[] = [];
  const unlinkedPaths: string[] = [];
  const mountedFiles: string[] = [];
  let inFlightFetches = 0;
  let maxInFlightFetches = 0;

  class MockOfflineRecognizer {
    private readonly decodingMethod: string;
    private readonly maxActivePaths?: number;
    handle = 1;
    constructor(config: Record<string, unknown>) {
      this.decodingMethod = String(config.decodingMethod ?? "unknown");
      this.maxActivePaths =
        typeof config.maxActivePaths === "number"
          ? config.maxActivePaths
          : undefined;
      if (
        options?.throwOnGreedyInit &&
        this.decodingMethod === "greedy_search"
      ) {
        throw new Error("Minimal mock supports only modified_beam_search");
      }
      initConfigs.push(config);
    }
    createStream() {
      let accepted: { sr: number; len: number } | null = null;
      return {
        acceptWaveform: (sr: number, wav: Float32Array) => {
          accepted = { sr, len: wav.length };
        },
        getAccepted: () => accepted,
        free: () => {},
      };
    }
    decode(stream: { getAccepted: () => { sr: number; len: number } | null }) {
      const rec = stream.getAccepted();
      if (rec) {
        decodeCalls.push({
          decodingMethod: this.decodingMethod,
          maxActivePaths: this.maxActivePaths,
          sampleCount: rec.len,
          sampleRate: rec.sr,
        });
      }
    }
    getResult() {
      return {
        text:
          this.decodingMethod === "greedy_search" ? "con meo" : "con mèo mướp",
      };
    }
    free() {
      freedRecognizers.push(this.decodingMethod);
    }
  }

  const fakeSelf: Record<string, unknown> = {
    performance: { now: () => 50 },
    postMessage: (m: Record<string, unknown>) => posted.push(m),
    OfflineRecognizer: MockOfflineRecognizer,
    crypto: {
      subtle: {
        digest: async (_alg: string, buf: ArrayBuffer) => {
          const entry = Object.entries(MODEL_SPEC_SIZES).find(
            ([, len]) => len === buf.byteLength,
          );
          const hex = entry
            ? MODEL_SPEC_HASHES[entry[0]]
            : crypto
                .createHash("sha256")
                .update(Buffer.from(buf))
                .digest("hex");
          return Uint8Array.from(Buffer.from(hex, "hex")).buffer;
        },
      },
    },
    fetch: async (url: string) => {
      const name = url.split("/").pop() ?? "";
      const size = MODEL_SPEC_SIZES[name] ?? 4;
      inFlightFetches += 1;
      if (inFlightFetches > maxInFlightFetches) {
        maxInFlightFetches = inFlightFetches;
      }
      await Promise.resolve();
      inFlightFetches -= 1;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => new ArrayBuffer(size),
      };
    },
    indexedDB: undefined,
    onmessage: null,
  };

  vm.runInNewContext(workerSrc, {
    self: fakeSelf,
    fetch: fakeSelf.fetch,
    crypto: fakeSelf.crypto,
    indexedDB: undefined,
    OfflineRecognizer: MockOfflineRecognizer,
    importScripts: () => {
      const mod = fakeSelf.Module as Record<string, unknown>;
      mod.FS_unlink = (p: string) => {
        unlinkedPaths.push(p);
      };
      mod.FS_createDataFile = (_dir: string, name: string) => {
        mountedFiles.push(name);
      };
      (mod.onRuntimeInitialized as () => void)();
    },
    Float32Array,
    Uint8Array,
    ArrayBuffer,
    Map,
    Set,
    Promise,
    Error,
    String,
    Number,
    Date,
    Math,
    Object,
    JSON,
  });

  return {
    workerSrc,
    onmessage: fakeSelf.onmessage as (ev: {
      data: Record<string, unknown>;
    }) => Promise<void>,
    posted,
    initConfigs,
    decodeCalls,
    freedRecognizers,
    unlinkedPaths,
    mountedFiles,
    getMaxInFlightFetches: () => maxInFlightFetches,
  };
}

describe("Instant WASM STT latency architecture", () => {
  beforeEach(() => {
    resetVoiceEngineStatus();
    resetBrowserWasmSttForTests();
    resetLocalSttEmergencyStateForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetBrowserWasmSttForTests();
    resetVoiceEngineStatus();
    resetLocalSttEmergencyStateForTests();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("initializes dual beam+greedy recognizers from the same mounted FS files without extra fetches or forbidden text-bias substrings", async () => {
    const harness = loadSherpaWorkerHarness();
    expect(harness.workerSrc).not.toContain("hotwords");
    expect(harness.workerSrc).not.toContain("keyterms");

    await harness.onmessage({ data: { type: "init", id: "init-dual" } });

    expect(harness.getMaxInFlightFetches()).toBe(4);
    expect(harness.mountedFiles).toEqual([
      "encoder.int8.onnx",
      "decoder.onnx",
      "joiner.int8.onnx",
      "tokens.txt",
    ]);
    // Both recognizers must be instantiated before MEMFS files are unlinked
    expect(harness.initConfigs).toHaveLength(2);
    expect(harness.initConfigs[0]).toMatchObject({
      decodingMethod: "modified_beam_search",
      maxActivePaths: 4,
      blankPenalty: 0,
    });
    expect(harness.initConfigs[1]).toMatchObject({
      decodingMethod: "greedy_search",
      maxActivePaths: 1,
    });
    // Exactly 1 warmup stream runs during init to preserve worker warmup contract
    expect(harness.decodeCalls).toHaveLength(1);
    expect(harness.decodeCalls[0]).toMatchObject({
      decodingMethod: "modified_beam_search",
      sampleCount: 4000,
    });

    // Interim decode on 4.0s utterance slices trailing 2.6s and uses greedy_search
    const longSpeech = makeVoicedSine(16_000 * 4, 16_000, 0.08);
    await harness.onmessage({
      data: {
        type: "transcribe",
        id: "interim-long",
        samples: longSpeech,
        sampleRate: 16_000,
        voicedDurationMs: 4000,
        interim: true,
      },
    });

    expect(harness.decodeCalls[1]?.decodingMethod).toBe("greedy_search");
    expect(harness.decodeCalls[1]?.maxActivePaths).toBe(1);
    // 2.6s trailing slice (41,600) + <=0.18s lead + <=0.35s trail <= 50,080 (<< 64,000 raw 4.0s)
    expect(harness.decodeCalls[1]?.sampleCount).toBeLessThanOrEqual(50_080);
    expect(harness.posted.find((m) => m.id === "interim-long")).toMatchObject({
      windowed: true,
    });

    // Final decode (!interim) keeps full 4.0s utterance and modified_beam_search (maxActivePaths: 4)
    await harness.onmessage({
      data: {
        type: "transcribe",
        id: "final-long",
        samples: longSpeech,
        sampleRate: 16_000,
        voicedDurationMs: 4000,
        interim: false,
      },
    });

    expect(harness.decodeCalls[2]).toMatchObject({
      decodingMethod: "modified_beam_search",
      maxActivePaths: 4,
    });
    expect(harness.decodeCalls[2]?.sampleCount).toBeGreaterThanOrEqual(
      16_000 * 4,
    );
    expect(harness.posted.find((m) => m.id === "final-long")).toMatchObject({
      type: "result",
      text: "con mèo mướp",
    });

    await harness.onmessage({ data: { type: "dispose", id: "disp-dual" } });
    expect(harness.freedRecognizers).toEqual([
      "greedy_search",
      "modified_beam_search",
    ]);
  });

  it("gracefully falls back to primary recognizer when minimal OfflineRecognizer rejects secondary greedy init", async () => {
    const harness = loadSherpaWorkerHarness({ throwOnGreedyInit: true });
    await harness.onmessage({ data: { type: "init", id: "init-fallback" } });

    expect(harness.initConfigs).toHaveLength(1);
    expect(harness.initConfigs[0]).toMatchObject({
      decodingMethod: "modified_beam_search",
    });

    const speech = makeVoicedSine(16_000 * 3, 16_000, 0.08);
    await harness.onmessage({
      data: {
        type: "transcribe",
        id: "interim-fallback",
        samples: speech,
        sampleRate: 16_000,
        interim: true,
      },
    });

    expect(harness.decodeCalls[1]?.decodingMethod).toBe("modified_beam_search");
    expect(harness.decodeCalls[1]?.sampleCount).toBeLessThanOrEqual(50_080);
  });

  it("plumbs { interim?: boolean } through BrowserWasmSttClient.transcribeSamples and transcribeBlob", async () => {
    const postedPayloads: Array<Record<string, unknown>> = [];
    class FakeWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: Record<string, unknown>) {
        postedPayloads.push(msg);
        queueMicrotask(() => {
          if (msg.type === "init") {
            this.onmessage?.({
              data: { type: "ready", id: msg.id },
            } as MessageEvent);
          } else if (msg.type === "transcribe") {
            this.onmessage?.({
              data: {
                type: "result",
                id: msg.id,
                text: "mèo",
                decodeMs: 12,
                windowed: msg.interim,
              },
            } as MessageEvent);
          }
        });
      }
      terminate() {}
    }

    vi.stubGlobal("Worker", FakeWorker);
    if (!globalThis.crypto?.subtle) {
      vi.stubGlobal("crypto", { subtle: { digest: vi.fn() } });
    }

    const client = new BrowserWasmSttClient();
    await expect(
      client.transcribeSamples(makeVoicedSine(3200), { interim: true }),
    ).resolves.toMatchObject({ windowed: true });
    const wavBlob = encodeFloat32ToWav16kBlob(makeVoicedSine(3200));
    await client.transcribeBlob(wavBlob, { interim: true });
    await client.transcribeSamples(makeVoicedSine(3200));

    const transcribeMsgs = postedPayloads.filter(
      (p) => p.type === "transcribe",
    );
    expect(transcribeMsgs).toHaveLength(3);
    expect(transcribeMsgs[0]?.interim).toBe(true);
    expect(transcribeMsgs[1]?.interim).toBe(true);
    expect(transcribeMsgs[2]?.interim).toBeUndefined();
    client.dispose();
  });

  function startColdReading() {
    vi.useFakeTimers();
    let settle!: (ok: boolean) => void;
    const decode = vi.fn();
    class ColdWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      postMessage(msg: { type: string; id: string; interim?: boolean }) {
        if (msg.type === "init") {
          settle = (ok) =>
            this.onmessage?.({
              data: {
                id: msg.id,
                type: ok ? "ready" : "error",
                message: "offline",
              },
            } as MessageEvent);
        } else if (msg.type === "transcribe") {
          decode(msg.interim);
          this.onmessage?.({
            data: { id: msg.id, type: "result", text: "chào con" },
          } as MessageEvent);
        }
      }
      terminate() {}
    }
    vi.stubGlobal("Worker", ColdWorker);
    if (!globalThis.crypto?.subtle) {
      vi.stubGlobal("crypto", { subtle: { digest: vi.fn() } });
    }
    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: false, stt_ready: false, tts_ready: false },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });
    const upload = vi.fn();
    const rec = new LocalSegmentSpeechRecognition(
      { transcribe: upload } as unknown as SpeechService,
      () => ({ sessionId: "first-read", pageId: "page-1" }),
    );
    const capture = rec as unknown as {
      openAudioGraph: () => Promise<boolean>;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    vi.spyOn(capture, "openAudioGraph").mockResolvedValue(true);
    const loading: boolean[] = [];
    const results: string[] = [];
    const errors: string[] = [];
    rec.onModelLoadingChange = (pending) => loading.push(pending);
    rec.onresult = (event) =>
      results.push(event.results[event.resultIndex]![0].transcript);
    rec.onerror = (event) => errors.push(event.error ?? "unknown");
    rec.start();
    for (let i = 0; i < 15; i++) capture.consumeSamples16k(makeVoicedSine(640));
    for (let i = 0; i < 15; i++)
      capture.consumeSamples16k(new Float32Array(640));
    return { rec, results, errors, loading, decode, upload, settle };
  }

  it("keeps the first phrase during a slow model download without announcing readiness early", async () => {
    const run = startColdReading();
    await vi.advanceTimersByTimeAsync(13_000);
    expect(run.errors).toEqual([]);
    expect(run.loading).toEqual([true]);
    expect(run.decode).not.toHaveBeenCalled();
    run.settle(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.loading).toEqual([true, false]);
    expect(run.results).toEqual(["chào con"]);
    expect(run.decode).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(run.upload).not.toHaveBeenCalled();
    run.rec.abort();
  });

  it("drops cold audio on stop and never signals ready for the old run", async () => {
    const run = startColdReading();
    const ended = vi.fn();
    run.rec.onend = ended;
    run.rec.stop();
    await vi.advanceTimersByTimeAsync(1_501);
    expect(ended).toHaveBeenCalledOnce();
    run.settle(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.loading).toEqual([true]);
    expect(run.results).toEqual([]);
    expect(run.errors).toEqual([]);
    expect(run.decode).not.toHaveBeenCalled();
    expect(run.upload).not.toHaveBeenCalled();
  });

  it("reports a real model failure once and never sends cold audio to an unapproved provider", async () => {
    const run = startColdReading();
    run.settle(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(run.errors).toEqual(["stt-unavailable"]);
    expect(run.results).toEqual([]);
    expect(run.upload).not.toHaveBeenCalled();
    run.rec.abort();
  });

  it("previews at 180 ms, follows voiced speech across quiet dips and cancels stale work on final flush", async () => {
    const sentMsgs: Array<Record<string, unknown>> = [];
    const pendingInterimResolvers: Array<() => void> = [];

    class SlowInterimWasmWorker {
      onmessage: ((e: MessageEvent) => void) | null = null;
      onerror: ((e: ErrorEvent) => void) | null = null;
      postMessage(msg: Record<string, unknown>) {
        sentMsgs.push(msg);
        if (msg.type === "init") {
          queueMicrotask(() => {
            this.onmessage?.({
              data: { type: "ready", id: msg.id },
            } as MessageEvent);
          });
        } else if (msg.type === "transcribe") {
          if (msg.interim) {
            pendingInterimResolvers.push(() => {
              this.onmessage?.({
                data: {
                  type: "result",
                  id: msg.id,
                  text: "cá",
                  decodeMs: 14,
                },
              } as MessageEvent);
            });
          } else {
            queueMicrotask(() => {
              this.onmessage?.({
                data: {
                  type: "result",
                  id: msg.id,
                  text: "cá vàng",
                  decodeMs: 28,
                },
              } as MessageEvent);
            });
          }
        }
      }
      terminate() {}
    }

    vi.stubGlobal("Worker", SlowInterimWasmWorker);
    if (!globalThis.crypto?.subtle) {
      vi.stubGlobal("crypto", { subtle: { digest: vi.fn() } });
    }
    await getBrowserWasmSttClient().init();

    setCachedVoiceEngineHealth({
      default_mode: "local_only",
      default_voice_id: "local_north_truc_ly",
      local: { available: false, stt_ready: false, tts_ready: false },
      google: {
        stt_configured: false,
        tts_configured: false,
        stt_cooldown: false,
        tts_cooldown: false,
      },
    });

    const rec = new LocalSegmentSpeechRecognition(
      { transcribe: vi.fn() } as unknown as SpeechService,
      () => ({ sessionId: "sess-instant-wasm", pageId: "p-1" }),
    );
    const events: Array<{ isFinal: boolean; text: string }> = [];
    rec.onresult = (ev) => {
      const item = ev.results[ev.resultIndex];
      if (item) {
        events.push({ isFinal: item.isFinal, text: item[0].transcript });
      }
    };
    rec.start();

    const internal = rec as unknown as {
      active: boolean;
      consumeSamples16k: (chunk: Float32Array) => void;
    };
    internal.active = true;

    const voiced = makeVoicedSine(640, 16_000, 0.08); // 40ms
    const silent = new Float32Array(640); // 40ms

    for (let i = 0; i < 4; i += 1) internal.consumeSamples16k(voiced);
    internal.consumeSamples16k(voiced.subarray(0, 320));
    await vi.waitFor(() => {
      expect(
        sentMsgs.find((m) => m.type === "transcribe" && m.interim === true),
      ).toBeDefined();
    });
    pendingInterimResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toContainEqual({ isFinal: false, text: "cá" });

    // A 40 ms gap inside a syllable should not delay the next 160 ms update.
    internal.consumeSamples16k(voiced);
    internal.consumeSamples16k(silent);
    internal.consumeSamples16k(voiced);
    internal.consumeSamples16k(voiced);
    await vi.waitFor(() => {
      expect(
        sentMsgs.filter((m) => m.type === "transcribe" && m.interim === true),
      ).toHaveLength(2);
    });
    const interimMsgs = sentMsgs.filter(
      (m) => m.type === "transcribe" && m.interim === true,
    );

    // Silence reaches >=300ms while 2nd interim is still in flight -> aborts interim & emits final
    for (let i = 0; i < 9; i += 1) internal.consumeSamples16k(silent);
    await new Promise((r) => setTimeout(r, 30));

    const cancelMsgs = sentMsgs.filter((m) => m.type === "cancel");
    expect(cancelMsgs.some((m) => m.id === interimMsgs[1]?.id)).toBe(true);
    const finalMsgs = sentMsgs.filter(
      (m) => m.type === "transcribe" && !m.interim,
    );
    expect(finalMsgs).toHaveLength(1);
    expect(events.filter((e) => e.isFinal)).toEqual([
      { isFinal: true, text: "cá vàng" },
    ]);
    rec.abort();
  });

  it("shows the whole rolling phrase but never carries preview words into a final or another utterance", async () => {
    const client = getBrowserWasmSttClient();
    vi.spyOn(client, "isReady").mockReturnValue(true);
    vi.spyOn(client, "transcribeSamples")
      .mockResolvedValueOnce({ text: "chào con hôm nay cô trò", decodeMs: 15 })
      .mockResolvedValueOnce({
        text: "hôm nay cô trò mình",
        decodeMs: 18,
        windowed: true,
      })
      .mockResolvedValueOnce({ text: "hôm nay cô trò mình", decodeMs: 40 })
      .mockResolvedValueOnce({
        text: "cô trò mình đọc",
        decodeMs: 19,
        windowed: true,
      });
    const rec = new LocalSegmentSpeechRecognition({
      transcribe: vi.fn(),
    } as unknown as SpeechService);
    const capture = rec as unknown as {
      active: boolean;
      usingWasmStt: boolean;
      consumeSamples16k: (samples: Float32Array) => void;
    };
    capture.active = true;
    capture.usingWasmStt = true;
    rec.interimResults = true;
    const results: Array<[boolean, string]> = [];
    rec.onresult = (e) => {
      const item = e.results[e.resultIndex];
      results.push([item.isFinal, item[0].transcript]);
    };
    const voiced = makeVoicedSine(320);
    const feed = (chunk: Float32Array, n: number) => {
      for (let i = 0; i < n; i += 1) capture.consumeSamples16k(chunk);
    };
    try {
      feed(voiced, 10);
      await vi.waitFor(() => expect(results).toHaveLength(1));
      feed(voiced, 8);
      await vi.waitFor(() =>
        expect(results[1]).toEqual([false, "chào con hôm nay cô trò mình"]),
      );
      feed(new Float32Array(320), 17);
      await vi.waitFor(() =>
        expect(results[2]).toEqual([true, "hôm nay cô trò mình"]),
      );
      feed(voiced, 10);
      await vi.waitFor(() =>
        expect(results[3]).toEqual([false, "cô trò mình đọc"]),
      );
    } finally {
      rec.abort();
    }
  });

  it("uses tightened 280ms/420ms silence defaults and 20ms settle in word-practice-engine while honoring overrides", () => {
    expect(SHORT_WORD_CAPTURE_CONFIG.acousticSettleMs).toBe(20);
    expect(SHORT_WORD_CAPTURE_CONFIG.postSpeechSilenceMs).toBe(280);
    expect(PHRASE_CAPTURE_CONFIG.acousticSettleMs).toBe(20);
    expect(PHRASE_CAPTURE_CONFIG.postSpeechSilenceMs).toBe(420);

    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 480,
        speechObserved: true,
        silenceElapsedMs: 280,
      }),
    ).toBe(true);

    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 1_000,
        speechObserved: true,
        silenceElapsedMs: 419,
        config: PHRASE_CAPTURE_CONFIG,
      }),
    ).toBe(false);
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 1_000,
        speechObserved: true,
        silenceElapsedMs: 420,
        config: PHRASE_CAPTURE_CONFIG,
      }),
    ).toBe(true);

    // Explicit caller overrides take precedence over tightened defaults
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 600,
        speechObserved: true,
        silenceElapsedMs: 350,
        config: { postSpeechSilenceMs: 600 },
      }),
    ).toBe(false);
    expect(
      shouldAutoStopShortWordCapture({
        elapsedMs: 600,
        speechObserved: true,
        silenceElapsedMs: 600,
        config: { postSpeechSilenceMs: 600 },
      }),
    ).toBe(true);
  });
});
