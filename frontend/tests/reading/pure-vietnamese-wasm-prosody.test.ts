import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
  normalizeVietnameseSpeechForWasmTts,
  numberToVietnameseWords,
} from "@/lib/reading/browser-wasm-tts";

function createPureVietnameseWorkerHarness(options?: {
  emitLangSwitchFlags?: boolean;
  unitSamplesCount?: number;
}) {
  const workerPath = path.resolve(
    process.cwd(),
    "public/workers/sherpa-tts-worker.js",
  );
  const workerSource = fs.readFileSync(workerPath, "utf8");

  const postedMessages: Array<Record<string, unknown>> = [];
  const phonemizeCalls: Array<{ text: string; voice: string }> = [];
  const generateCalls: Array<{
    text: string;
    speed: number;
    phonemeCodepoints: number[][];
  }> = [];
  const codepointToUnit = new Map<number, string>();
  let nextCodepoint = 1000;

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
  const fileRegex =
    /remoteName:\s*"([^"]+)",\s*localName:\s*"([^"]+)",\s*expectedBytes:\s*(\d+),\s*sha256:\s*"([a-f0-9]+)"/g;
  for (const m of workerSource.matchAll(fileRegex)) {
    const [, , localName, bytesStr, sha256] = m;
    const version = localName.startsWith("male_")
      ? "vits-piper-vi_VN-diemdam-medium"
      : "vits-piper-vi_VN-vais1000-medium";
    const keyName = localName.replace(/^(female|male)_/, "");
    idbRecords.set(`${version}/${keyName}`, {
      key: `${version}/${keyName}`,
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

  const mockPiper = {
    initialize: () => 0,
    phonemize(text: string, voice: string) {
      phonemizeCalls.push({ text, voice });
      const id = nextCodepoint++;
      codepointToUnit.set(id, text);
      if (options?.emitLangSwitchFlags) {
        // Inject eSpeak-NG "(en)" (40,101,110,41) and "(vi)" (40,118,105,41) markers around token
        return [[40, 101, 110, 41, 32, id, 32, 40, 118, 105, 41]];
      }
      return [[id]];
    },
  };

  const unitLen = options?.unitSamplesCount ?? 2205;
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
      const firstNonSpace =
        cfg.phonemeCodepoints[0]?.find((cp) => cp >= 1000) ?? 0;
      const unitText =
        codepointToUnit.get(firstNonSpace) ?? `cp:${firstNonSpace}`;
      generateCalls.push({
        text: unitText,
        speed: cfg.speed,
        phonemeCodepoints: cfg.phonemeCodepoints,
      });
      cfg.callback?.();
      const samples = new Float32Array(unitLen);
      for (let i = 0; i < samples.length; i += 1) {
        samples[i] = 0.25 * Math.sin((2 * Math.PI * 440 * i) / 22050);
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

  const ctx = vm.createContext(sandbox);
  vm.runInContext(workerSource, ctx, { filename: "sherpa-tts-worker.js" });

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
    ctx,
    dispatch,
    waitForMessage,
    phonemizeCalls,
    generateCalls,
    postedMessages,
    resolveEspeakVoiceForRegion: (region: unknown) =>
      vm.runInContext(
        `resolveEspeakVoiceForRegion(${JSON.stringify(region)})`,
        ctx,
      ) as string,
    sanitizeVietnameseTextForEspeak: (text: string) =>
      vm.runInContext(
        `sanitizeVietnameseTextForEspeak(${JSON.stringify(text)})`,
        ctx,
      ) as string,
  };
}

describe("Pure Vietnamese WASM TTS prosody & worker normalization", () => {
  it("locks resolveEspeakVoiceForRegion to 'vi' across all regions so Northern VITS never distorts tones", async () => {
    const harness = createPureVietnameseWorkerHarness();

    for (const region of [
      "north",
      "central",
      "south",
      "trung",
      "nam",
      "CENTRAL",
      "",
      undefined,
    ]) {
      expect(harness.resolveEspeakVoiceForRegion(region)).toBe("vi");
    }

    await harness.dispatch({ type: "init", id: "init_reg", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_reg",
    );

    await harness.dispatch({
      type: "synthesize",
      id: "synth_central",
      text: "Bé Na đi học.",
      gender: "female",
      region: "central",
      speed: 1.0,
      wordSample: false,
    });
    await harness.waitForMessage(
      (m) => m.type === "result" && m.id === "synth_central",
    );

    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "phonics_south",
      steps: [{ index: 0, spokenText: "nhờ, in, nhin", pauseAfterMs: 360 }],
      gender: "female",
      region: "south",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) => m.type === "phonics_stream_done" && m.id === "phonics_south",
    );

    expect(harness.phonemizeCalls.length).toBeGreaterThan(0);
    expect(harness.phonemizeCalls.every((c) => c.voice === "vi")).toBe(true);
  });

  it("eliminates English-accented speech by pre-transliterating Latin tokens and stripping '(en)'/'(vi)' flags", async () => {
    const harness = createPureVietnameseWorkerHarness({
      emitLangSwitchFlags: true,
    });

    expect(harness.sanitizeVietnameseTextForEspeak("ViRead")).toBe("Vi Rít");
    expect(
      harness.sanitizeVietnameseTextForEspeak("wifi quiz flash"),
    ).not.toMatch(/[fjwz]/i);
    // Keep genuine Vietnamese "ai" and valid Vietnamese syllables intact
    expect(
      harness.sanitizeVietnameseTextForEspeak("Ai đọc bài với bé Na?"),
    ).toBe("Ai đọc bài với bé Na?");

    await harness.dispatch({ type: "init", id: "init_en", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_en",
    );

    const callsBefore = harness.generateCalls.length;
    await harness.dispatch({
      type: "synthesize",
      id: "synth_viread",
      text: "ViRead giúp bé đọc chữ.",
      gender: "female",
      region: "north",
      speed: 1.0,
      wordSample: true,
    });
    await harness.waitForMessage(
      (m) => m.type === "result" && m.id === "synth_viread",
    );

    const synthCall = harness.generateCalls[callsBefore];
    expect(synthCall?.text).toBe("Vi Rít giúp bé đọc chữ.");
    const flatCps = synthCall?.phonemeCodepoints.flat() ?? [];
    // Parentheses '(' (40) / ')' (41) from "(en)"/"(vi)" flags must be stripped
    expect(flatCps).not.toContain(40);
    expect(flatCps).not.toContain(41);
  });

  it("paces spelling components, blends at the selected speed, and reuses warmed units", async () => {
    const harness = createPureVietnameseWorkerHarness({
      unitSamplesCount: 2205, // 0.1s mock unit
    });

    await harness.dispatch({ type: "init", id: "init_spd", gender: "female" });
    await harness.waitForMessage(
      (m) => m.type === "ready" && m.id === "init_spd",
    );

    // 1. wordSample at speed=1.0 -> 0.80
    const callsBeforeWord = harness.generateCalls.length;
    await harness.dispatch({
      type: "synthesize",
      id: "word_slow",
      text: "trường",
      gender: "female",
      region: "north",
      speed: 1.0,
      wordSample: true,
    });
    await harness.waitForMessage(
      (m) => m.type === "result" && m.id === "word_slow",
    );
    expect(harness.generateCalls[callsBeforeWord]?.speed).toBeCloseTo(0.8, 2);

    // Spelling components are slightly slower than the familiar blended rhyme.
    const callsBeforePhonics = harness.generateCalls.length;
    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "phonics_slow",
      steps: [
        {
          index: 0,
          kind: "rhyme_build",
          spokenText: "ư, ơ, ngờ, ương.",
          pauseAfterMs: 360,
        },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    const stepMsg = await harness.waitForMessage(
      (m) => m.type === "phonics_step" && m.id === "phonics_slow",
    );
    await harness.waitForMessage(
      (m) => m.type === "phonics_stream_done" && m.id === "phonics_slow",
    );

    const phonicsCalls = harness.generateCalls.slice(callsBeforePhonics);
    expect(phonicsCalls.map((c) => c.text)).toEqual(["ư", "ơ", "ngờ", "ương"]);
    expect(phonicsCalls[0]?.speed).toBeCloseTo(0.92, 2);
    expect(phonicsCalls[1]?.speed).toBeCloseTo(0.92, 2);
    expect(phonicsCalls[2]?.speed).toBeCloseTo(0.92, 2);
    expect(phonicsCalls[3]?.speed).toBeCloseTo(1, 2);

    const unitStarts = stepMsg.unitStarts as number[];
    expect(unitStarts).toHaveLength(4);
    expect(unitStarts[3] - unitStarts[2]).toBeCloseTo(0.23, 2);
    expect(Number(stepMsg.durationSeconds)).toBeCloseTo(0.77, 2);

    // The warmup and the first component use the same speed and cache entry.
    await harness.dispatch({
      type: "warm_phonics_units",
      id: "warm_slow",
      units: DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS,
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) => m.type === "warm_done" && m.id === "warm_slow",
    );

    const callsBeforeCompound = harness.generateCalls.length;
    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_cached_compound",
      unitCacheScope: "approved-v1",
      steps: [
        { index: 0, kind: "lead_unit", spokenText: "ương", pauseAfterMs: 75 },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) =>
        m.type === "phonics_stream_done" && m.id === "stream_cached_compound",
    );
    expect(harness.generateCalls.slice(callsBeforeCompound)).toHaveLength(0);
    await harness.dispatch({
      type: "synthesize_phonics_stream",
      id: "stream_private_compound",
      unitCacheScope: null,
      steps: [
        { index: 0, kind: "lead_unit", spokenText: "ương", pauseAfterMs: 75 },
      ],
      gender: "female",
      region: "north",
      speed: 1.0,
    });
    await harness.waitForMessage(
      (m) =>
        m.type === "phonics_stream_done" && m.id === "stream_private_compound",
    );
    expect(harness.generateCalls.slice(callsBeforeCompound)).toHaveLength(1);
  });

  it("converts integers, decimals, percentages, dates, and ratios into authentic Vietnamese words", () => {
    expect(numberToVietnameseWords(15)).toBe("mười lăm");
    expect(numberToVietnameseWords(21)).toBe("hai mươi mốt");
    expect(numberToVietnameseWords(24)).toBe("hai mươi tư");
    expect(numberToVietnameseWords(25)).toBe("hai mươi lăm");
    expect(numberToVietnameseWords(105)).toBe("một trăm linh năm");
    expect(numberToVietnameseWords(2026)).toBe(
      "hai nghìn không trăm hai mươi sáu",
    );

    expect(normalizeVietnameseSpeechForWasmTts("Đạt 98,5%")).toBe(
      "Đạt chín mươi tám phẩy năm phần trăm",
    );
    expect(normalizeVietnameseSpeechForWasmTts("Điểm trung bình 98,5.")).toBe(
      "Điểm trung bình chín mươi tám phẩy năm.",
    );
    expect(normalizeVietnameseSpeechForWasmTts("Hôm nay 12/5/2026.")).toBe(
      "Hôm nay ngày mười hai tháng năm năm hai nghìn không trăm hai mươi sáu.",
    );
    expect(normalizeVietnameseSpeechForWasmTts("Tỉ lệ 1/3 và 3/4.")).toBe(
      "Tỉ lệ một phần ba và ba phần tư.",
    );
    expect(normalizeVietnameseSpeechForWasmTts("Câu 1/3: ViRead lớp 2")).toBe(
      "Câu một trên ba: Vi Rít lớp hai",
    );
  });

  it("preserves grouped decimal quantities in Vietnamese reading text", () => {
    for (const [source, expected] of [
      [
        "Độ dài 1.234,56 mét.",
        "Độ dài một nghìn hai trăm ba mươi tư phẩy năm mươi sáu mét.",
      ],
      ["Khối lượng 2.000,05 gam.", "Khối lượng hai nghìn phẩy không năm gam."],
      [
        "Giảm 1.234,56%.",
        "Giảm một nghìn hai trăm ba mươi tư phẩy năm mươi sáu phần trăm.",
      ],
      ["Có 1.234 học sinh.", "Có một nghìn hai trăm ba mươi tư học sinh."],
      [
        "Số 1.000.001,0005.",
        "Số một triệu không trăm linh một phẩy không không không năm.",
      ],
      ["Điểm 3,5.", "Điểm ba phẩy năm."],
    ]) {
      expect(normalizeVietnameseSpeechForWasmTts(source)).toBe(expected);
    }
  });

  it("preserves every fractional digit in percentages", () => {
    for (const [source, expected] of [
      [
        "Giảm 1.234,0005%.",
        "Giảm một nghìn hai trăm ba mươi tư phẩy không không không năm phần trăm.",
      ],
      ["Giảm 0,0005%.", "Giảm không phẩy không không không năm phần trăm."],
      ["Tỉ lệ 0,00123%.", "Tỉ lệ không phẩy không không một hai ba phần trăm."],
      ["Giảm 25%.", "Giảm hai mươi lăm phần trăm."],
      ["Giảm 0.0005%.", "Giảm không phẩy không không không năm phần trăm."],
    ]) {
      expect(normalizeVietnameseSpeechForWasmTts(source)).toBe(expected);
    }
  });

  it("preserves line breaks and narrative ellipses (never 'chỗ trống'), and frames quoted target words", () => {
    const poem = normalizeVietnameseSpeechForWasmTts(
      "Trăm năm trong cõi người ta\nChữ “tài” chữ 'mệnh' khéo là ghét nhau…",
    );
    expect(poem).toBe(
      "Trăm năm trong cõi người ta\nChữ, tài, chữ, mệnh, khéo là ghét nhau…",
    );
    expect(poem).not.toContain("chỗ trống");

    const storyEllipsis = normalizeVietnameseSpeechForWasmTts(
      "Ngoài kia... gió thổi nhẹ… rồi bé đọc từ “bông hoa” nhé.",
    );
    expect(storyEllipsis).toBe(
      "Ngoài kia… gió thổi nhẹ… rồi bé đọc từ, bông hoa, nhé.",
    );
    expect(storyEllipsis).not.toContain("chỗ trống");

    expect(normalizeVietnameseSpeechForWasmTts('Chú ý từ "mốt".')).toBe(
      "Chú ý từ, mốt.",
    );
  });

  it("expands DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS with compound onsets and rimes", () => {
    for (const unit of [
      "ngờ",
      "gờ",
      "chờ",
      "trờ",
      "nhờ",
      "khờ",
      "phờ",
      "thờ",
      "gi",
      "giờ",
      "quờ",
      "ca",
      "ương",
      "uyên",
      "oăng",
      "oanh",
      "uynh",
      "iêng",
      "uông",
    ]) {
      expect(DEFAULT_VIETNAMESE_PHONICS_WARMUP_UNITS).toContain(unit);
    }
  });
});
