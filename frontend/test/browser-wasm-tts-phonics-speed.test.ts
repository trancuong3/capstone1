import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BrowserWasmTtsClient,
  DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
  type BrowserWasmPhonicsStepEvent,
  getBrowserWasmTtsClient,
  resetBrowserWasmTtsForTests,
} from "@/lib/reading/browser-wasm-tts";
import {
  resetVoicePreloaderForTests,
  warmWasmTtsIfNeeded,
} from "@/lib/reading/voice-preloader";

interface PostedWorkerMessage {
  type?: string;
  id?: string;
  [key: string]: unknown;
}

class ControlledMockWorker {
  static instances: ControlledMockWorker[] = [];
  onmessage: ((event: MessageEvent) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  posted: PostedWorkerMessage[] = [];
  terminated = false;
  onPost?: (msg: PostedWorkerMessage, worker: ControlledMockWorker) => void;

  constructor(public readonly scriptUrl: string) {
    ControlledMockWorker.instances.push(this);
  }

  postMessage(msg: PostedWorkerMessage): void {
    this.posted.push(msg);
    this.onPost?.(msg, this);
  }

  emit(data: Record<string, unknown>): void {
    this.onmessage?.({ data } as MessageEvent);
  }

  terminate(): void {
    this.terminated = true;
  }
}

function makeDummyWavBuffer(tag = 1): ArrayBuffer {
  const buf = new ArrayBuffer(48);
  const view = new DataView(buf);
  view.setUint32(0, 0x46464952, true); // RIFF
  view.setUint32(44, tag, true);
  return buf;
}

function createWorkerHarness() {
  const workerPath = path.resolve(
    process.cwd(),
    "public/workers/sherpa-tts-worker.js",
  );
  const workerSource = fs.readFileSync(workerPath, "utf8");

  const postedMessages: Array<Record<string, unknown>> = [];
  const timeline: string[] = [];
  const generatedCalls: Array<{ text: string; speed: number }> = [];
  const codepointToUnit = new Map<number, string>();
  let nextCodepoint = 1000;

  // Build an in-memory IndexedDB stub whose records satisfy byteLength & verifiedSha256
  // checks without allocating 63 MB buffers.
  const idbRecords = new Map<string, Record<string, unknown>>();
  const espeakRegex =
    /rel:\s*"([^"]+)",\s*expectedBytes:\s*(\d+),\s*sha256:\s*"([a-f0-9]+)"/g;
  for (const m of workerSource.matchAll(espeakRegex)) {
    const [, rel, bytesStr, sha256] = m;
    idbRecords.set(`espeak-ng-data/${rel}`, {
      key: `espeak-ng-data/${rel}`,
      verifiedSha256: sha256,
      buffer: { byteLength: Number(bytesStr) },
    });
  }
  const modelSpecs = [
    {
      version: "vits-piper-vi_VN-vais1000-medium",
      names: ["model.onnx", "tokens.txt"],
    },
    {
      version: "vits-piper-vi_VN-diemdam-medium",
      names: ["model.onnx", "tokens.txt"],
    },
  ];
  const fileRegex =
    /remoteName:\s*"([^"]+)",\s*localName:\s*"([^"]+)",\s*expectedBytes:\s*(\d+),\s*sha256:\s*"([a-f0-9]+)"/g;
  const matchedFiles = Array.from(workerSource.matchAll(fileRegex));
  for (let idx = 0; idx < matchedFiles.length; idx += 1) {
    const [, , localName, bytesStr, sha256] = matchedFiles[idx];
    const spec = localName.startsWith("male_") ? modelSpecs[1] : modelSpecs[0];
    const keyName = localName.replace(/^(female|male)_/, "");
    idbRecords.set(`${spec.version}/${keyName}`, {
      key: `${spec.version}/${keyName}`,
      verifiedSha256: sha256,
      buffer: { byteLength: Number(bytesStr) },
    });
  }

  const fakeIndexedDB = {
    open() {
      const req: Record<string, unknown> = {
        result: {
          objectStoreNames: { contains: () => true },
          createObjectStore: () => undefined,
          close: () => undefined,
          transaction() {
            const tx: Record<string, unknown> = {
              objectStore() {
                return {
                  get(key: string) {
                    const getReq: Record<string, unknown> = {
                      result: idbRecords.get(key) ?? null,
                    };
                    queueMicrotask(() => {
                      (getReq.onsuccess as (() => void) | undefined)?.();
                    });
                    return getReq;
                  },
                  put() {
                    queueMicrotask(() => {
                      (tx.oncomplete as (() => void) | undefined)?.();
                    });
                  },
                  delete() {
                    queueMicrotask(() => {
                      (tx.oncomplete as (() => void) | undefined)?.();
                    });
                  },
                };
              },
            };
            return tx;
          },
        },
      };
      queueMicrotask(() => {
        (req.onsuccess as (() => void) | undefined)?.();
      });
      return req;
    },
  };

  let onGenerateHook: ((unitText: string, speed: number) => void) | null = null;
  let brokenUnit: "phonemes" | "silence" | null = null;

  const mockPiper = {
    initialize: () => 0,
    phonemize(text: string) {
      if (brokenUnit === "phonemes" && text === "nờ") return [];
      const id = nextCodepoint++;
      codepointToUnit.set(id, text);
      return [[id]];
    },
  };

  const mockTts = {
    sampleRate: 22050,
    free: vi.fn(),
    generateWithConfig(
      _text: string,
      cfg: {
        phonemeCodepoints: number[][];
        speed: number;
        callback?: () => number;
      },
    ) {
      const cp = cfg.phonemeCodepoints[0]?.[0] ?? 0;
      const unitText = codepointToUnit.get(cp) ?? `cp:${cp}`;
      generatedCalls.push({ text: unitText, speed: cfg.speed });
      timeline.push(`gen:${unitText}`);
      onGenerateHook?.(unitText, cfg.speed);
      cfg.callback?.();
      const samples = new Float32Array(2205);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] =
          brokenUnit === "silence" && unitText === "nờ"
            ? 0
            : 0.25 * Math.sin((2 * Math.PI * 440 * i) / 22050);
      }
      return { samples, sampleRate: 22050 };
    },
  };

  const listeners: Array<(msg: Record<string, unknown>) => void> = [];

  const workerSelf: Record<string, unknown> = {
    indexedDB: fakeIndexedDB,
    performance: { now: () => Date.now() },
    crypto: globalThis.crypto,
    postMessage(msg: Record<string, unknown>) {
      postedMessages.push(msg);
      if (msg.type === "phonics_step") {
        timeline.push(`post:step:${String(msg.sequenceIndex)}`);
      } else if (msg.type === "phonics_stream_done") {
        timeline.push("post:stream_done");
      } else if (msg.type === "warm_done") {
        timeline.push(`post:warm_done:${String(msg.warmedCount)}`);
      }
      for (const listener of [...listeners]) {
        listener(msg);
      }
    },
    initPiperPhonemizeRuntime(opts: {
      preRun?: Array<() => void>;
      onRuntimeInitialized?: () => void;
    }) {
      const mod = {
        ...mockPiper,
        FS: {
          mkdirTree: () => undefined,
          writeFile: () => undefined,
        },
      };
      queueMicrotask(() => {
        for (const fn of opts.preRun ?? []) fn();
        opts.onRuntimeInitialized?.();
      });
      return mod;
    },
    initSherpaOnnxTtsRuntime(opts: { onRuntimeInitialized?: () => void }) {
      const mod = {
        FS: {
          unlink: () => undefined,
          writeFile: () => undefined,
        },
      };
      queueMicrotask(() => {
        opts.onRuntimeInitialized?.();
      });
      return mod;
    },
    createOfflineTts() {
      return mockTts;
    },
  };

  const sandbox: Record<string, unknown> = {
    self: workerSelf,
    importScripts: () => undefined,
    setTimeout,
    clearTimeout,
    AbortController,
    Float32Array,
    Int16Array,
    Uint8Array,
    ArrayBuffer,
    DataView,
    Map,
    Set,
    Promise,
    Error,
    Number,
    String,
    Math,
    Date,
    Array,
    Object,
  };

  vm.runInNewContext(workerSource, sandbox, {
    filename: "sherpa-tts-worker.js",
  });

  const dispatch = (data: Record<string, unknown>) => {
    const handler = workerSelf.onmessage as
      | ((evt: { data: Record<string, unknown> }) => Promise<void> | void)
      | undefined;
    return handler?.({ data });
  };

  const waitForMessage = (
    predicate: (msg: Record<string, unknown>) => boolean,
    timeoutMs = 3_000,
  ) =>
    new Promise<Record<string, unknown>>((resolve, reject) => {
      const existing = postedMessages.find(predicate);
      if (existing) {
        resolve(existing);
        return;
      }
      const timer = setTimeout(() => {
        const idx = listeners.indexOf(onMsg);
        if (idx >= 0) listeners.splice(idx, 1);
        reject(new Error("Timed out waiting for worker message"));
      }, timeoutMs);
      const onMsg = (msg: Record<string, unknown>) => {
        if (!predicate(msg)) return;
        clearTimeout(timer);
        const idx = listeners.indexOf(onMsg);
        if (idx >= 0) listeners.splice(idx, 1);
        resolve(msg);
      };
      listeners.push(onMsg);
    });

  return {
    dispatch,
    waitForMessage,
    postedMessages,
    timeline,
    generatedCalls,
    breakUnit(mode: "phonemes" | "silence") {
      brokenUnit = mode;
    },
    setOnGenerateHook(fn: ((unitText: string, speed: number) => void) | null) {
      onGenerateHook = fn;
    },
    getCacheSize(): number {
      return vm.runInContext(
        "PHONICS_UNIT_CACHE.size",
        vm.createContext(sandbox),
      );
    },
  };
}

describe("BrowserWasmTtsClient streaming phonics & warmup", () => {
  const originalWorker = globalThis.Worker;

  beforeEach(() => {
    ControlledMockWorker.instances = [];
    vi.stubGlobal("Worker", ControlledMockWorker);
    resetBrowserWasmTtsForTests();
    resetVoicePreloaderForTests();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetBrowserWasmTtsForTests();
    resetVoicePreloaderForTests();
    if (originalWorker) {
      vi.stubGlobal("Worker", originalWorker);
    } else {
      vi.unstubAllGlobals();
    }
  });

  it("exports Vietnamese phonics warmup primitives covering all 5 tones plus onsets and vowels", () => {
    for (const tone of ["huyền", "sắc", "hỏi", "ngã", "nặng"]) {
      expect(DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS).toContain(tone);
    }
    for (const vowel of [
      "a",
      "ă",
      "â",
      "e",
      "ê",
      "i",
      "o",
      "ô",
      "ơ",
      "u",
      "ư",
    ]) {
      expect(DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS).toContain(vowel);
    }
    for (const onset of ["bờ", "nhờ", "thờ", "trờ", "chờ", "khờ", "ngờ"]) {
      expect(DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS).toContain(onset);
    }
  });

  it("delivers phonics steps incrementally via onStepReady and resolves on phonics_stream_done", async () => {
    const client = new BrowserWasmTtsClient();
    const receivedSteps: BrowserWasmPhonicsStepEvent[] = [];

    const streamPromise = client.synthesizePhonicsStream(
      [
        {
          index: 0,
          kind: "rhyme",
          spokenText: "i → nờ → in",
          pauseAfterMs: 360,
        },
        {
          index: 1,
          kind: "blend",
          spokenText: "nhờ → in → nhin",
          pauseAfterMs: 380,
        },
      ],
      {
        gender: "female",
        region: "north",
        speed: 1.0,
        unitCacheScope: "approved-v1",
        onStepReady: (step) => receivedSteps.push(step),
      },
    );

    const worker = ControlledMockWorker.instances[0];
    expect(worker).toBeDefined();

    // 1. Complete init
    const initMsg = worker.posted.find((m) => m.type === "init");
    expect(initMsg).toBeDefined();
    worker.emit({
      type: "ready",
      id: initMsg?.id,
      gender: "female",
      readyGenders: ["female"],
    });

    await new Promise((r) => setTimeout(r, 0));

    const streamMsg = worker.posted.find(
      (m) => m.type === "synthesize_phonics_stream",
    );
    expect(streamMsg).toBeDefined();
    expect(streamMsg?.priority).toBe("high");
    expect(streamMsg?.unitCacheScope).toBe("approved-v1");

    // 2. Emit Step 0 first -> callback fires immediately before Step 1 arrives
    worker.emit({
      type: "phonics_step",
      id: streamMsg?.id,
      stepIndex: 0,
      sequenceIndex: 0,
      totalSteps: 2,
      gender: "female",
      readyGenders: ["female"],
      sampleRate: 22050,
      durationSeconds: 0.9,
      pauseAfterMs: 360,
      synthMs: 42,
      wavBuffer: makeDummyWavBuffer(10),
    });

    expect(receivedSteps).toHaveLength(1);
    expect(receivedSteps[0].stepIndex).toBe(0);
    expect(receivedSteps[0].sequenceIndex).toBe(0);
    expect(receivedSteps[0].totalSteps).toBe(2);
    expect(receivedSteps[0].wavBuffer.byteLength).toBe(48);

    // 3. Emit Step 1 and stream completion
    worker.emit({
      type: "phonics_step",
      id: streamMsg?.id,
      stepIndex: 1,
      sequenceIndex: 1,
      totalSteps: 2,
      gender: "female",
      readyGenders: ["female"],
      sampleRate: 22050,
      durationSeconds: 1.05,
      pauseAfterMs: 380,
      synthMs: 31,
      wavBuffer: makeDummyWavBuffer(20),
    });
    worker.emit({
      type: "phonics_stream_done",
      id: streamMsg?.id,
      gender: "female",
      readyGenders: ["female"],
    });

    await streamPromise;
    expect(receivedSteps).toHaveLength(2);
    expect(receivedSteps[1].stepIndex).toBe(1);
    expect(receivedSteps[1].synthMs).toBe(31);
  });

  it("refreshes per-step timeout on each phonics_step and times out if a step stalls", async () => {
    vi.useFakeTimers();
    const client = new BrowserWasmTtsClient();
    const received: number[] = [];

    const initPromise = client.init({ gender: "female" });
    const worker = ControlledMockWorker.instances[0];
    const initMsg = worker.posted[0];
    worker.emit({
      type: "ready",
      id: initMsg.id,
      gender: "female",
      readyGenders: ["female"],
    });
    await initPromise;

    const streamPromise = client.synthesizePhonicsStream(
      [
        { index: 0, spokenText: "i, nờ, in", pauseAfterMs: 300 },
        { index: 1, spokenText: "nhờ, in, nhin", pauseAfterMs: 300 },
        { index: 2, spokenText: "nhin, huyền, nhìn", pauseAfterMs: 300 },
      ],
      {
        gender: "female",
        stepTimeoutMs: 500,
        onStepReady: (step) => received.push(step.stepIndex),
      },
    );

    await Promise.resolve();
    const streamMsg = worker.posted.find(
      (m) => m.type === "synthesize_phonics_stream",
    );
    expect(streamMsg).toBeDefined();

    // Advance 400ms (< 500ms) -> Step 0 arrives -> refreshes timer!
    vi.advanceTimersByTime(400);
    worker.emit({
      type: "phonics_step",
      id: streamMsg?.id,
      stepIndex: 0,
      sequenceIndex: 0,
      totalSteps: 3,
      gender: "female",
      sampleRate: 22050,
      durationSeconds: 0.7,
      pauseAfterMs: 300,
      synthMs: 50,
      wavBuffer: makeDummyWavBuffer(1),
    });

    // Advance another 400ms (total 800ms > 500ms, but only 400ms since Step 0) -> Step 1 arrives!
    vi.advanceTimersByTime(400);
    worker.emit({
      type: "phonics_step",
      id: streamMsg?.id,
      stepIndex: 1,
      sequenceIndex: 1,
      totalSteps: 3,
      gender: "female",
      sampleRate: 22050,
      durationSeconds: 0.7,
      pauseAfterMs: 300,
      synthMs: 50,
      wavBuffer: makeDummyWavBuffer(2),
    });
    expect(received).toEqual([0, 1]);

    // Now stall for 550ms without Step 2 -> must time out and cancel worker job
    const rejectionExpectation =
      expect(streamPromise).rejects.toThrow(/timed out/i);
    vi.advanceTimersByTime(550);
    await rejectionExpectation;

    expect(
      worker.posted.some((m) => m.type === "cancel" && m.id === streamMsg?.id),
    ).toBe(true);
  });

  it("aborts streaming cleanly via AbortSignal and sends cancel to worker", async () => {
    const client = new BrowserWasmTtsClient();
    const initPromise = client.init({ gender: "female" });
    const worker = ControlledMockWorker.instances[0];
    worker.emit({
      type: "ready",
      id: worker.posted[0].id,
      gender: "female",
      readyGenders: ["female"],
    });
    await initPromise;

    const controller = new AbortController();
    const received: number[] = [];
    const streamPromise = client.synthesizePhonicsStream(
      [
        { index: 0, spokenText: "i, nờ, in", pauseAfterMs: 300 },
        { index: 1, spokenText: "nhờ, in, nhin", pauseAfterMs: 300 },
      ],
      {
        gender: "female",
        signal: controller.signal,
        onStepReady: (s) => received.push(s.stepIndex),
      },
    );

    await Promise.resolve();
    const streamMsg = worker.posted.find(
      (m) => m.type === "synthesize_phonics_stream",
    );
    controller.abort();

    await expect(streamPromise).rejects.toThrow(/Aborted/i);
    expect(streamMsg?.unitCacheScope).toBeNull();
    expect(
      worker.posted.some((m) => m.type === "cancel" && m.id === streamMsg?.id),
    ).toBe(true);

    // Late step after abort must be ignored
    worker.emit({
      type: "phonics_step",
      id: streamMsg?.id,
      stepIndex: 0,
      sequenceIndex: 0,
      totalSteps: 2,
      gender: "female",
      sampleRate: 22050,
      durationSeconds: 0.5,
      pauseAfterMs: 300,
      synthMs: 20,
      wavBuffer: makeDummyWavBuffer(1),
    });
    expect(received).toEqual([]);
  });

  it("dedupes warmPhonicsUnits and immediately cancels active warmup on high-priority interactive requests", async () => {
    const client = new BrowserWasmTtsClient();
    const initPromise = client.init({ gender: "female" });
    const worker = ControlledMockWorker.instances[0];
    worker.emit({
      type: "ready",
      id: worker.posted[0].id,
      gender: "female",
      readyGenders: ["female"],
    });
    await initPromise;

    // Repeated calls with same params dedupe to a single worker message
    const warm1 = client.warmPhonicsUnits(["huyền", "sắc", "i"], {
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    const warm2 = client.warmPhonicsUnits(["huyền", "sắc", "i"], {
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    const warmPosts = worker.posted.filter(
      (m) => m.type === "warm_phonics_units",
    );
    expect(warmPosts).toHaveLength(1);
    const warmId = warmPosts[0].id;

    // Starting a high-priority stream cancels the active warmup immediately
    const streamPromise = client.synthesizePhonicsStream(
      [{ index: 0, spokenText: "i, nờ, in", pauseAfterMs: 300 }],
      {
        gender: "female",
        priority: "high",
        onStepReady: () => undefined,
      },
    );

    await warm1;
    await warm2;
    expect(
      worker.posted.some((m) => m.type === "cancel" && m.id === warmId),
    ).toBe(true);

    await Promise.resolve();
    const streamMsg = worker.posted.find(
      (m) => m.type === "synthesize_phonics_stream",
    );
    worker.emit({
      type: "phonics_stream_done",
      id: streamMsg?.id,
      gender: "female",
      readyGenders: ["female"],
    });
    await streamPromise;

    // Because previous warmup was cancelled before completing, a subsequent warmup can run & complete
    const warm3 = client.warmPhonicsUnits(["huyền", "sắc", "i"], {
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    const warmPostsAfter = worker.posted.filter(
      (m) => m.type === "warm_phonics_units",
    );
    expect(warmPostsAfter).toHaveLength(2);
    worker.emit({
      type: "warm_done",
      id: warmPostsAfter[1].id,
      warmedCount: 3,
      completed: true,
    });
    await warm3;

    // Once completed, calling warmPhonicsUnits again with the same key is a no-op
    await client.warmPhonicsUnits(["huyền", "sắc", "i"], {
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    expect(
      worker.posted.filter((m) => m.type === "warm_phonics_units"),
    ).toHaveLength(2);
  });

  it("triggers warmPhonicsUnits from voice-preloader after WASM TTS warmup succeeds", async () => {
    const client = getBrowserWasmTtsClient();
    const initSpy = vi.spyOn(client, "init").mockResolvedValue(undefined);
    const isReadySpy = vi.spyOn(client, "isReady").mockReturnValue(false);
    const warmSpy = vi
      .spyOn(client, "warmPhonicsUnits")
      .mockResolvedValue(undefined);

    const ok = await warmWasmTtsIfNeeded("female", {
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
      elevenlabs: {
        tts_configured: false,
        tts_cooldown: false,
      },
    } as never);

    expect(ok).toBe(true);
    expect(initSpy).toHaveBeenCalledWith({ gender: "female" });
    expect(warmSpy).toHaveBeenCalledTimes(1);
    expect(warmSpy).toHaveBeenCalledWith(
      DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
      expect.objectContaining({ gender: "female" }),
    );
    expect(isReadySpy).toHaveBeenCalled();
  });
});

describe("sherpa-tts-worker.js phonics LRU cache, streaming, and interruptible warmup", () => {
  it.each(["synthesize_phonics_stream", "synthesize_phonics"])(
    "keeps private speech out of unit reuse and isolates each revision in %s",
    async (type) => {
      const harness = createWorkerHarness();
      await harness.dispatch({
        type: "init",
        id: "init_scope",
        gender: "female",
      });
      const read = async (id: string, unitCacheScope?: string | null) => {
        const previous = harness.generatedCalls.length;
        await harness.dispatch({
          id,
          type,
          gender: "female",
          region: "north",
          speed: 1,
          unitCacheScope,
          steps: [
            {
              index: 0,
              kind: "whole_syllable",
              spokenText: "giấy",
              pauseAfterMs: 80,
            },
            {
              index: 1,
              kind: "context_phrase",
              spokenText: "Bé gấp giấy.",
              pauseAfterMs: 0,
            },
            // The word at the end of the lesson already occurred above.
            // It may be reused inside this request, even for a private scan.
            {
              index: 2,
              kind: "whole_syllable",
              spokenText: "giấy",
              pauseAfterMs: 0,
            },
          ],
        });
        const resultType =
          type === "synthesize_phonics"
            ? "phonics_result"
            : "phonics_stream_done";
        expect(
          harness.postedMessages.some(
            (msg) => msg.id === id && msg.type === resultType,
          ),
        ).toBe(true);
        return harness.generatedCalls.length - previous;
      };
      expect(await read("private_1", null)).toBe(2);
      expect(harness.getCacheSize()).toBe(0);
      expect(await read("public_1", "first")).toBe(2);
      expect(await read("public_2", "first")).toBe(0);
      expect(await read("private_2", null)).toBe(2);
      expect(await read("different", "next")).toBe(2);
      expect(await read("missing")).toBe(2);
      expect(harness.getCacheSize()).toBe(4);
    },
  );

  it.each(["phonemes", "silence"] as const)(
    "rejects missing %s instead of silently dropping a spelling unit",
    async (mode) => {
      const harness = createWorkerHarness();
      await harness.dispatch({
        type: "init",
        id: "integrity_init",
        gender: "female",
      });
      harness.breakUnit(mode);
      await harness.dispatch({
        type: "synthesize_phonics_stream",
        id: "integrity_stream",
        gender: "female",
        speed: 1,
        steps: [{ index: 0, spokenText: "i, nờ, in", pauseAfterMs: 360 }],
      });
      expect(
        harness.postedMessages.some(
          (message) =>
            message.type === "error" && message.id === "integrity_stream",
        ),
      ).toBe(true);
      expect(
        harness.postedMessages.some(
          (message) =>
            message.type === "phonics_step" &&
            message.id === "integrity_stream",
        ),
      ).toBe(false);
    },
  );
  it("uses the word's natural pace and encodes brief spelling gaps with PCM unit timings", async () => {
    const harness = createWorkerHarness();
    await harness.dispatch({
      type: "init",
      id: "levels_init",
      gender: "female",
    });
    await harness.dispatch({
      type: "synthesize_phonics",
      id: "levels",
      gender: "female",
      speed: 1,
      steps: [
        {
          index: 0,
          kind: "rhyme_build",
          spokenText: "ô, ngờ, ông.",
          pauseAfterMs: 420,
        },
        {
          index: 1,
          kind: "whole_syllable",
          spokenText: "ông.",
          pauseAfterMs: 320,
        },
      ],
    });

    const result = await harness.waitForMessage(
      (message) => message.type === "phonics_result" && message.id === "levels",
    );
    const [rhyme, word] = result.stepTimings as {
      startSec: number;
      endSec: number;
      unitStarts: number[];
    }[];
    expect(rhyme.unitStarts).toHaveLength(3);
    expect(rhyme.unitStarts[1]).toBeGreaterThan(rhyme.unitStarts[0]);
    expect(rhyme.unitStarts[2]).toBeGreaterThan(rhyme.unitStarts[1]);
    expect(word.unitStarts).toHaveLength(1);
    expect(word.startSec - rhyme.endSec).toBeCloseTo(0.13, 2);
    expect(result.durationSeconds).toBe(word.endSec);
    expect(harness.generatedCalls.filter(({ text }) => text !== "a")).toEqual([
      { text: "ô", speed: 0.92 },
      { text: "ngờ", speed: 0.92 },
      { text: "ông", speed: 1 },
    ]);

    const wav = new DataView(result.wavBuffer as ArrayBuffer);
    const sampleRate = wav.getUint32(24, true);
    for (const start of rhyme.unitStarts) {
      const sample = wav.getInt16(
        44 + 2 * Math.round(start * sampleRate),
        true,
      );
      expect(Math.abs(sample) / 32767).toBeGreaterThanOrEqual(0.0079);
    }
  });

  it("caches duplicate phonics units in PHONICS_UNIT_CACHE so generateWithConfig runs once per unique unit", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_1", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_1",
    );

    // Word 1: "nhìn" -> "nhìn" appears as final blend in BOTH step 2 and step 3!
    // Word 2: "pin"  -> "i", "nờ", "in" (final) AND "in" (non-final in "pờ, in, pin") reuse cache!
    const stepsNhin = [
      { index: 0, spokenText: "i, nờ, in", pauseAfterMs: 360 },
      { index: 1, spokenText: "nhờ, in, nhin", pauseAfterMs: 380 },
      { index: 2, spokenText: "nhin, huyền, nhìn", pauseAfterMs: 380 },
      { index: 3, spokenText: "nhìn", pauseAfterMs: 0 },
    ];
    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_nhin",
      unitCacheScope: "approved-v1",
      steps: stepsNhin,
      gender: "female",
      region: "north",
      speed: 1.0,
      priority: "high",
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_stream_done" && m.id === "stream_nhin",
    );

    // "nhìn" (final blend) was synthesized ONLY ONCE despite appearing in both step 2 and step 3
    const nhinCalls = harness.generatedCalls.filter((c) => c.text === "nhìn");
    expect(nhinCalls).toHaveLength(1);

    const callsAfterNhin = harness.generatedCalls.length;

    // Second word "bìn" shares "i", "nờ", "in" (step 0), "in" (non-final step 1), "huyền" (step 2)
    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_bin",
      unitCacheScope: "approved-v1",
      steps: [
        { index: 0, spokenText: "i, nờ, in", pauseAfterMs: 360 },
        { index: 1, spokenText: "bờ, in, bin", pauseAfterMs: 380 },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
      priority: "high",
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_stream_done" && m.id === "stream_bin",
    );

    const binOnlyCalls = harness.generatedCalls
      .slice(callsAfterNhin)
      .map((c) => c.text);
    // Step 0 ("i", "nờ", "in") and "in" (non-final) were ALL cache hits -> only "bờ" and "bin" ran!
    expect(binOnlyCalls).toEqual(["bờ", "bin"]);

    // Legacy synthesize_phonics also reuses PHONICS_UNIT_CACHE (0 new calls for "nhìn"!)
    const callsBeforeLegacy = harness.generatedCalls.length;
    await harness.dispatch({
      type: "synthesize_phonics",
      id: "legacy_nhin",
      unitCacheScope: "approved-v1",
      steps: stepsNhin,
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    const legacyRes = await harness.waitForMessage(
      (m) => m.type === "phonics_result" && m.id === "legacy_nhin",
    );
    expect(harness.generatedCalls.length).toBe(callsBeforeLegacy);
    expect(Array.isArray(legacyRes.stepTimings)).toBe(true);
    expect((legacyRes.stepTimings as unknown[]).length).toBe(4);
  });

  it("posts Step 0 phonics_step BEFORE Step 1 begins synthesizing", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_2", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_2",
    );

    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_order",
      steps: [
        { index: 0, spokenText: "a, cờ, ac", pauseAfterMs: 320 },
        { index: 1, spokenText: "bờ, ac, bac", pauseAfterMs: 340 },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
      priority: "high",
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_stream_done" && m.id === "stream_order",
    );

    const postStep0Idx = harness.timeline.indexOf("post:step:0");
    const genStep1FirstUnitIdx = harness.timeline.indexOf("gen:bờ");
    const postStep1Idx = harness.timeline.indexOf("post:step:1");

    expect(postStep0Idx).toBeGreaterThan(-1);
    expect(genStep1FirstUnitIdx).toBeGreaterThan(postStep0Idx);
    expect(postStep1Idx).toBeGreaterThan(genStep1FirstUnitIdx);

    const step0Msg = harness.postedMessages.find(
      (m) => m.type === "phonics_step" && m.sequenceIndex === 0,
    );
    expect(step0Msg?.wavBuffer).toBeInstanceOf(ArrayBuffer);
    const wavHeader = new DataView(step0Msg?.wavBuffer as ArrayBuffer);
    expect(wavHeader.getUint32(0, true)).toBe(0x46464952); // RIFF
  });

  it("yields warm_phonics_units immediately when a high-priority request arrives", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_3", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_3",
    );

    // As soon as warmup synthesizes its very first unit, fire a high-priority stream!
    let triggeredHighPriority = false;
    harness.setOnGenerateHook((unitText) => {
      if (!triggeredHighPriority && unitText === "huyền") {
        triggeredHighPriority = true;
        void harness.dispatch({
          type: "synthesize_phonics_stream",
          id: "hp_stream",
          steps: [{ index: 0, spokenText: "mờ, a, ma", pauseAfterMs: 300 }],
          gender: "female",
          region: "north",
          speed: 1.0,
          priority: "high",
        });
      }
    });

    const warmUnits = ["huyền", "sắc", "hỏi", "ngã", "nặng", "bờ", "cờ", "dờ"];
    const warmDispatch = harness.dispatch({
      type: "warm_phonics_units",
      id: "warm_bg",
      units: warmUnits,
      gender: "female",
      region: "north",
      speed: 1.0,
    });

    await Promise.all([
      warmDispatch,
      harness.waitForMessage(
        (m) => m.type === "phonics_stream_done" && m.id === "hp_stream",
      ),
      harness.waitForMessage(
        (m) => m.type === "warm_done" && m.id === "warm_bg",
      ),
    ]);

    const warmDone = harness.postedMessages.find(
      (m) => m.type === "warm_done" && m.id === "warm_bg",
    );
    expect(warmDone?.completed).toBe(false);
    // Warmup stopped after unit 0 ("huyền") instead of running all 8 units!
    expect(Number(warmDone?.warmedCount)).toBe(1);
    expect(
      harness.generatedCalls.some((c) => c.text === "sắc" || c.text === "dờ"),
    ).toBe(false);
  });

  it("clears PHONICS_UNIT_CACHE on dispose", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_4", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_4",
    );

    await harness.dispatch({
      type: "warm_phonics_units",
      id: "warm_1",
      units: ["huyền", "sắc"],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) => m.type === "warm_done" && m.id === "warm_1",
    );

    // Dispose should clear PHONICS_UNIT_CACHE so re-warming after re-init runs generation again
    await harness.dispatch({ type: "dispose", id: "disp_1" });
    await harness.waitForMessage(
      (m) => m.type === "disposed" && m.id === "disp_1",
    );

    await harness.dispatch({ type: "init", id: "init_5", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_5",
    );

    const callsBeforeRewarm = harness.generatedCalls.length;
    await harness.dispatch({
      type: "warm_phonics_units",
      id: "warm_2",
      units: ["huyền", "sắc"],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    const warm2 = await harness.waitForMessage(
      (m) => m.type === "warm_done" && m.id === "warm_2",
    );
    expect(warm2.warmedCount).toBe(2);
    expect(harness.generatedCalls.length).toBe(callsBeforeRewarm + 2);
  });

  it("cancels synthesize_phonics_stream cleanly between steps without synthesizing remaining steps", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_5", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_5",
    );

    const streamRun = harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_cancel",
      steps: [
        { index: 0, spokenText: "i, nờ, in", pauseAfterMs: 320 },
        { index: 1, spokenText: "nhờ, in, nhin", pauseAfterMs: 340 },
        { index: 2, spokenText: "nhin, huyền, nhìn", pauseAfterMs: 360 },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
      priority: "high",
    });

    await harness.waitForMessage(
      (m) =>
        m.type === "phonics_step" &&
        m.id === "stream_cancel" &&
        m.sequenceIndex === 0,
    );
    await harness.dispatch({ type: "cancel", id: "stream_cancel" });
    await streamRun;

    const postedForReq = harness.postedMessages.filter(
      (m) => m.id === "stream_cancel",
    );
    expect(postedForReq).toHaveLength(1);
    expect(postedForReq[0].type).toBe("phonics_step");
    expect(postedForReq[0].sequenceIndex).toBe(0);
    expect(harness.generatedCalls.some((c) => c.text === "nhờ")).toBe(false);
  });

  it("bounds PHONICS_UNIT_CACHE to 320 entries using LRU eviction", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_6", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_6",
    );

    // Populate 325 unique units via legacy synthesize_phonics (runs synchronously without 325 setTimeout ticks)
    const manyUnits = Array.from({ length: 325 }, (_, i) => `u${i}`);
    const stepText = `${manyUnits.join(", ")}, final`;
    await harness.dispatch({
      type: "synthesize_phonics",
      id: "fill_lru",
      unitCacheScope: "approved-v1",
      steps: [{ index: 0, spokenText: stepText, pauseAfterMs: 0 }],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_result" && m.id === "fill_lru",
    );

    const callsBeforeProbe = harness.generatedCalls.length;
    // u0 (oldest) was evicted -> re-synthesized; u324 (recent) is still cached -> NOT re-synthesized
    await harness.dispatch({
      type: "synthesize_phonics",
      id: "probe_lru",
      unitCacheScope: "approved-v1",
      steps: [{ index: 0, spokenText: "u0, u324, final", pauseAfterMs: 0 }],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_result" && m.id === "probe_lru",
    );

    const probeCalls = harness.generatedCalls
      .slice(callsBeforeProbe)
      .map((c) => c.text);
    expect(probeCalls).toContain("u0");
    expect(probeCalls).not.toContain("u324");
    expect(probeCalls).not.toContain("final");
  });

  it("keeps short female vocatives and tone drills audible without trailing comma phonemes", async () => {
    const h = createWorkerHarness();
    await h.dispatch({ type: "init", id: "short-init", gender: "female" });
    await h.waitForMessage((m) => m.type === "ready" && m.id === "short-init");
    const offset = h.generatedCalls.length;
    await h.dispatch({
      type: "synthesize",
      id: "short",
      gender: "female",
      speed: 0.9,
      text: "Bà ơi, nghe nhé! Ma, má, mà, mả, mã, mạ.",
    });
    const result = await h.waitForMessage(
      (m) => m.type === "result" && m.id === "short",
    );
    expect(h.generatedCalls.slice(offset).map((c) => c.text)).toEqual([
      "Bà ơi.",
      "nghe nhé!",
      "Ma.",
      "má.",
      "mà.",
      "mả.",
      "mã.",
      "mạ.",
    ]);
    expect(Number(result.durationSeconds)).toBeGreaterThan(2);
  });

  it("splits story text at Vietnamese punctuation & line breaks with child-friendly pauses and pacing", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_7", gender: "male" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_7",
    );

    const callsBefore = harness.generatedCalls.length;
    await harness.dispatch({
      type: "synthesize",
      id: "synth_prosody",
      text: "Khu vườn nhỏ của bé Na\nSáng chủ nhật, bé Na ra vườn… Em tưới cây!",
      gender: "male",
      region: "central",
      speed: 1.0,
      wordSample: false,
    });
    const res = await harness.waitForMessage(
      (m) => m.type === "result" && m.id === "synth_prosody",
    );

    const storyCalls = harness.generatedCalls.slice(callsBefore);
    expect(storyCalls.map((c) => c.text)).toEqual([
      "Khu vườn nhỏ của bé Na",
      "Sáng chủ nhật,",
      "bé Na ra vườn…",
      "Em tưới cây!",
    ]);
    expect(storyCalls[0]?.speed).toBeCloseTo(0.92, 2);
    // 4 short mock units + explicit 0.65s (\n) + 0.28s (,) + 0.40s (…) pauses => > 1.3s total WAV!
    expect(Number(res.durationSeconds)).toBeGreaterThan(1.3);
  });

  it("hits PHONICS_UNIT_CACHE with 0 ONNX calls on lead_unit micro-step after DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS", async () => {
    const harness = createWorkerHarness();

    await harness.dispatch({ type: "init", id: "init_8", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_8",
    );

    await harness.dispatch({
      type: "warm_phonics_units",
      id: "warm_default",
      units: DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) => m.type === "warm_done" && m.id === "warm_default",
    );

    const callsBeforeLead = harness.generatedCalls.length;
    // "nắng" starts with "á, ngờ, ăng" -> lead_unit is "á" (spoken name of "ă"), must be a 0-ONNX cache hit!
    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_lead",
      unitCacheScope: "approved-v1",
      steps: [
        { index: 0, kind: "lead_unit", spokenText: "á", pauseAfterMs: 75 },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
      priority: "high",
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_stream_done" && m.id === "stream_lead",
    );
    expect(harness.generatedCalls.slice(callsBeforeLead)).toHaveLength(0);
  });
});
