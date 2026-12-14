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

function loadSherpaWorkerHarness(options?: {
  throwOnGreedyInit?: boolean;
  online?: boolean;
  fetchTokens?: (signal: AbortSignal) => Promise<Response | undefined>;
  corruptTokens?: boolean;
}) {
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
  const requests: string[] = [];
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
    navigator: { onLine: options?.online ?? true },
    performance: { now: () => 50 },
    postMessage: (m: Record<string, unknown>) => posted.push(m),
    OfflineRecognizer: MockOfflineRecognizer,
    crypto: {
      subtle: {
        digest: async (_alg: string, buf: ArrayBuffer) => {
          const entry = Object.entries(MODEL_SPEC_SIZES).find(
            ([, len]) => len === buf.byteLength,
          );
          if (options?.corruptTokens && entry?.[0] === "tokens.txt") {
            return new Uint8Array(32).buffer;
          }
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
    fetch: async (url: string, init: { signal: AbortSignal }) => {
      const name = url.split("/").pop() ?? "";
      requests.push(name);
      if (name === "tokens.txt" && options?.fetchTokens) {
        const response = await options.fetchTokens(init.signal);
        if (response) return response;
      }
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
    AbortController,
    setTimeout,
    clearTimeout,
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
    requests,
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

  it.each(["connection", "body", 408, 502, 503, 504])(
    "retries only the interrupted model file once on %s",
    async (failure) => {
      vi.useFakeTimers();
      const fetchTokens = vi.fn(async () => undefined as Response | undefined);
      if (failure === "connection") {
        fetchTokens.mockRejectedValueOnce(new TypeError("Failed to fetch"));
      } else if (failure === "body") {
        fetchTokens.mockResolvedValueOnce({
          ok: true,
          arrayBuffer: () => Promise.reject(new TypeError("Connection reset")),
        } as Response);
      } else {
        fetchTokens.mockResolvedValueOnce(
          new Response(null, { status: Number(failure) }),
        );
      }
      const h = loadSherpaWorkerHarness({ fetchTokens });
      const init = h.onmessage({ data: { type: "init", id: "retry" } });
      await vi.advanceTimersByTimeAsync(0);
      expect(h.requests).toEqual(Object.keys(MODEL_SPEC_SIZES));
      await vi.advanceTimersByTimeAsync(1000);
      await init;
      expect(h.requests).toEqual([
        ...Object.keys(MODEL_SPEC_SIZES),
        "tokens.txt",
      ]);
      expect(h.posted.at(-1)).toMatchObject({ type: "ready", id: "retry" });
      expect(h.mountedFiles).toEqual(Object.keys(MODEL_SPEC_SIZES));
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each([
    "offline",
    "abort",
    "not-found",
    "rate-limit",
    "retry-after",
    "size",
    "digest",
    "persistent",
  ])(
    "limits model retries on %s and never mounts unverified files",
    async (failure) => {
      vi.useFakeTimers();
      const h = loadSherpaWorkerHarness({
        online: failure !== "offline",
        corruptTokens: failure === "digest",
        fetchTokens: async () => {
          if (failure === "abort")
            throw new DOMException("Aborted", "AbortError");
          if (failure === "not-found")
            return new Response(null, { status: 404 });
          if (failure === "rate-limit")
            return new Response(null, { status: 429 });
          if (failure === "retry-after")
            return new Response(null, {
              status: 503,
              headers: { "Retry-After": "120" },
            });
          if (failure === "size") return new Response("incomplete");
          if (failure === "digest") return;
          throw new TypeError("Failed to fetch");
        },
      });
      const init = h.onmessage({ data: { type: "init", id: "fail" } });
      await vi.advanceTimersByTimeAsync(2000);
      await init;
      expect(h.requests.filter((name) => name === "tokens.txt")).toHaveLength(
        failure === "persistent" ? 2 : 1,
      );
      expect(h.posted.at(-1)).toMatchObject({ type: "error", id: "fail" });
      expect(h.mountedFiles).toHaveLength(0);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("ignores pending retries after the reader has disposed the worker", async () => {
    vi.useFakeTimers();
    const h = loadSherpaWorkerHarness({
      fetchTokens: async () => {
        throw new TypeError("Connection reset");
      },
    });
    const init = h.onmessage({ data: { type: "init", id: "start" } });
    await vi.advanceTimersByTimeAsync(0);
    await h.onmessage({ data: { type: "dispose", id: "leave" } });
    await vi.advanceTimersByTimeAsync(1000);
    await init;
    expect(h.requests).toEqual(Object.keys(MODEL_SPEC_SIZES));
    expect(h.mountedFiles).toHaveLength(0);
    expect(h.posted).not.toContainEqual({ type: "ready", id: "start" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps the original deadline across both download attempts", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const h = loadSherpaWorkerHarness({
      fetchTokens: async (signal) => {
        signals.push(signal);
        if (signals.length === 1) {
          await new Promise((resolve) => setTimeout(resolve, 20_000));
          throw new TypeError("Lost connection");
        }
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
        });
      },
    });
    const init = h.onmessage({ data: { type: "init", id: "budget" } });
    await vi.advanceTimersByTimeAsync(59_999);
    expect(signals).toHaveLength(2);
    expect(signals[1]).toBe(signals[0]);
    expect(signals[1].aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await init;
    expect(h.posted.at(-1)).toMatchObject({
      type: "error",
      message: expect.stringMatching(/timed out/),
    });
    expect(vi.getTimerCount()).toBe(0);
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
    for (const config of harness.initConfigs) {
      expect(config.modelConfig).toMatchObject({
        modelType: "transducer",
        transducer: {
          encoder: "/encoder.int8.onnx",
          decoder: "/decoder.onnx",
          joiner: "/joiner.int8.onnx",
        },
      });
    }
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
              data: { type: "result", id: msg.id, text: "mèo", decodeMs: 12 },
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
    await client.transcribeSamples(makeVoicedSine(3200), { interim: true });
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

  it("emits first-syllable WASM interim at 220ms and 100ms pause boundary with interim:true, then aborts stale interim on final flush", async () => {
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

    // 240ms continuous voiced (>= 220ms WASM_INTERIM_STEP_MS & >= 180ms gate) -> emits interim!
    for (let i = 0; i < 6; i += 1) internal.consumeSamples16k(voiced);
    await vi.waitFor(() => {
      expect(
        sentMsgs.find((m) => m.type === "transcribe" && m.interim === true),
      ).toBeDefined();
    });
    pendingInterimResolvers.shift()?.();
    await new Promise((r) => setTimeout(r, 15));
    expect(events).toContainEqual({ isFinal: false, text: "cá" });

    // Next 200ms voiced (>= 80ms fresh speech, < 220ms step) + 4 quiet frames (120ms pause after 1st-frame dip guard) -> triggers pause-boundary interim!
    for (let i = 0; i < 5; i += 1) internal.consumeSamples16k(voiced);
    for (let i = 0; i < 4; i += 1) internal.consumeSamples16k(silent);
    await vi.waitFor(() => {
      expect(
        sentMsgs.filter((m) => m.type === "transcribe" && m.interim === true),
      ).toHaveLength(2);
    });
    const interimMsgs = sentMsgs.filter(
      (m) => m.type === "transcribe" && m.interim === true,
    );

    // Silence reaches >=300ms while 2nd interim is still in flight -> aborts interim & emits final
    for (let i = 0; i < 5; i += 1) internal.consumeSamples16k(silent);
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
