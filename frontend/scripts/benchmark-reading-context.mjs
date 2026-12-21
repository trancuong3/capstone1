/**
 * Node 24. Paired synthetic Vietnamese retries. No devices, actual speakers,
 * expected text in the recognizer, or saved audio. Only --prepare may fetch
 * the pinned TTS and STT assets. Put the checked DEMAND channel in the cache
 * using scripts/viread_noise/corpus.py before running the offline experiment.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { chromium } from "@playwright/test";
import { createServer } from "vite";

const root = fileURLToPath(new URL("../", import.meta.url))
  .replaceAll("\\", "/")
  .replace(/\/$/, "");
const cache = join(root, "../.cache/reading-research");
const digest = (data) => createHash("sha256").update(data).digest("hex");
const origin = "http://127.0.0.1:3807";
const sources = new Map();
const publicFile = (key) => readFile(join(root, "public", key));
const stt = (await publicFile("workers/sherpa-stt-worker.js")).toString();
const tts = (await publicFile("workers/sherpa-tts-worker.js")).toString();

// Read only the constant metadata in the repository's two worker sources.
function manifest(worker, start, end, keys) {
  const first = worker.indexOf(start);
  const last = worker.indexOf(end, first);
  assert(first >= 0 && last > first);
  return runInNewContext(worker.slice(first, last) + ";({" + keys + "})");
}
const a = manifest(
  tts,
  "const ESPEAK_HF_BASE_URL",
  "let scriptsLoaded",
  "ESPEAK_HF_BASE_URL,ESPEAK_FILES,VOICE_MODEL_CONFIGS",
);
const b = manifest(
  stt,
  "const MODEL_VERSION",
  "let wasmModulePromise",
  "MODEL_VERSION,HF_BASE_URL,MODEL_FILES",
);
const assets = [
  ...a.ESPEAK_FILES.map((f) => ({
    ...f,
    url: a.ESPEAK_HF_BASE_URL + "/" + f.rel,
    key: "context27/assets/espeak-ng-data/" + f.rel,
  })),
  ...Object.values(a.VOICE_MODEL_CONFIGS).flatMap((voice) =>
    voice.files.map((f) => ({
      ...f,
      url: voice.baseUrl + "/" + f.remoteName,
      key: "context27/assets/" + f.localName,
    })),
  ),
  ...b.MODEL_FILES.map((f) => ({
    ...f,
    url: b.HF_BASE_URL + "/" + f.name,
    key: f.name,
  })),
];
for (const { url, key, sha256, expectedBytes } of assets) {
  assert.equal(new URL(url).origin, "https://huggingface.co");
  assert(!key.includes("..") && !key.includes("\\"));
  const file = join(cache, key);
  let data = await readFile(file).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (!data && process.argv.includes("--prepare")) {
    const response = await fetch(url, { signal: AbortSignal.timeout(150000) });
    assert(response.ok && new URL(response.url).protocol === "https:", key);
    data = Buffer.from(await response.arrayBuffer());
    assert.equal(digest(data), sha256);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, data, { flag: "wx" });
  }
  assert(data, "Missing " + key + ". Use --prepare once.");
  assert.equal(data.length, expectedBytes);
  assert.equal(digest(data), sha256);
  sources.set(url, data);
}
if (process.argv.includes("--prepare")) {
  console.log("Verified " + sources.size + " pinned model resources.");
  process.exit(0);
}

const noise = await readFile(join(cache, "noise/PCAFETER.wav"));
assert.equal(
  digest(noise),
  "854dd0e5ef334a66abdd02d6d2b3e9d01b685df033d0acd1cd06e471c062550b",
);
const shortAudio = await readFile(
  join(root, "lib/reading/short-word-audio.ts"),
  "utf8",
);
const moduleSource =
  stripTypeScriptTypes(shortAudio) + "\nexport { encodeMonoWav };";
// Target is always in the middle. The alternative inputs probe contextual
// guessing, not a child's pronunciation. Some may sound identical in speech.
const cases = [
  ["mây nghỉ chân", "nghĩ"],
  ["bé mở cửa", "mỡ"],
  ["lúa đã vàng", "đả"],
  ["bà kể chuyện", "kế"],
  ["con cá nhỏ", "cà"],
  ["bé vẽ hoa", "vẻ"],
  ["mẹ hái quả", "hải"],
  ["nhà có mèo", "cò"],
  ["làn sương mỏng", "xương"],
  ["chú trâu nhỏ", "châu"],
  ["trời nắng đẹp", "lắng"],
  ["chim sẻ hót", "xẻ"],
  ["chiếc lá xanh", "ná"],
  ["cánh đồng rộng", "dồng"],
  ["mẹ chở bé", "trở"],
  ["bé thả diều", "tả"],
];
// Fixed second set moves the target to the edges of the prompt. Use it
// only after deciding the practice rule with the centre-position set.
const boundaries = [
  ["mẹ gói bánh", "mè"],
  ["bà đan áo", "bá"],
  ["nhà bên suối", "nhã"],
  ["cỏ ven đường", "cò"],
  ["suối có cá", "cà"],
  ["em thích vẽ", "vẻ"],
  ["ra sân nghỉ", "nghĩ"],
  ["ông kể chuyện", "chuyên"],
  ["sao trên trời", "xao"],
  ["nồi cơm thơm", "lồi"],
  ["chú thỏ trắng", "trú"],
  ["lá me bay", "ná"],
  ["mặt trời lên", "nên"],
  ["hoa màu xanh", "sanh"],
  ["bé vẽ tranh", "chanh"],
  ["chờ đến trưa", "chưa"],
];
// Separate stress set. Same written onset, vowel and tone, different
// final consonant. This does not assign a pronunciation to any region.
const finals = [
  ["chiếc bàn nhỏ", "bàng"],
  ["lá vàng rơi", "vàn"],
  ["đàn con nhỏ", "cong"],
  ["vầng trăng sáng", "trăn"],
  ["trời sáng rồi", "sán"],
  ["bé mang cặp", "man"],
  ["cua càng to", "càn"],
  ["bản tin sáng", "tim"],
  ["gió mát lành", "mác"],
  ["bãi cát trắng", "các"],
  ["chào bác nhé", "bát"],
  ["có một con", "mộc"],
  ["mái tóc dài", "tót"],
  ["đôi mắt sáng", "mắc"],
  ["gieo hạt mầm", "hạc"],
  ["bé chắc chắn", "chắt"],
];
const edges = process.argv.includes("--edges");
const codas = process.argv.includes("--codas");
assert(!(edges && codas), "Choose one case set");
const selected = codas ? finals : edges ? boundaries : cases;
const contrasts = codas ? ["nasal", "stop"] : ["tone", "onset"];
const conditions = ["clean", "cafeteria10", "cafeteria0", "hum0"];
const smoke = process.argv.includes("--smoke");
const jobs = (smoke ? selected.slice(0, 1) : selected).map(
  ([line, variant], index) => {
    const words = line.split(" ");
    const position = edges ? (index % 8 < 4 ? 0 : 2) : 1;
    const target = words[position];
    return {
      index,
      line,
      target,
      variant,
      phrases: {
        single: target,
        phrase: line,
        other: variant,
        otherPhrase: words.with(position, variant).join(" "),
        omitted: words.toSpliced(position, 1).join(" "),
        background: null,
      },
    };
  },
);
const app = await createServer({
  root,
  configFile: false,
  logLevel: "silent",
  resolve: { alias: { "@": root } },
  server: { middlewareMode: true, watch: null, hmr: false },
  optimizeDeps: { noDiscovery: true },
});
let rules;
try {
  rules = await app.ssrLoadModule("/lib/reading/retry-word-recognition.ts");
  for (const { target, variant, line } of jobs) {
    assert.equal(rules.shortWordContext(target, line), line);
    assert(rules.needsSpokenContext(target, variant, line), line);
  }
} finally {
  await app.close();
}

const unknown = [];
const browser = await chromium.launch();
const results = [];
let version;
try {
  version = browser.version();
  const sandbox = await browser.newContext({
    permissions: [],
    serviceWorkers: "block",
  });
  await sandbox.route("**/*", async (route) => {
    const url = route.request().url();
    if (url === origin + "/")
      return route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>ViRead offline</title>",
      });
    if (url === origin + "/prepare.js")
      return route.fulfill({
        contentType: "text/javascript",
        body: moduleSource,
      });
    if (url === origin + "/background.wav")
      return route.fulfill({ contentType: "audio/wav", body: noise });
    if (sources.has(url))
      return route.fulfill({
        body: sources.get(url),
        contentType: "application/octet-stream",
        headers: { "access-control-allow-origin": "*" },
      });
    const { pathname, origin: site } = new URL(url);
    if (
      site === origin &&
      /^\/(workers\/sherpa-(stt|tts)-worker\.js|wasm\/sherpa(-tts)?\/[\w-]+\.(js|wasm))$/.test(
        pathname,
      )
    ) {
      return route.fulfill({
        body: await publicFile(pathname.slice(1)),
        contentType: pathname.endsWith(".js")
          ? "text/javascript"
          : "application/wasm",
      });
    }
    unknown.push(new URL(url).origin);
    await route.abort();
  });
  const page = await sandbox.newPage();
  await page.goto(origin);
  await page.evaluate(async () => {
    const { prepareShortWordAudio, encodeMonoWav } =
      await import("/prepare.js");
    const speech = new Worker("/workers/sherpa-stt-worker.js");
    const voice = new Worker("/workers/sherpa-tts-worker.js");
    let seq = 0;
    function send(worker, payload) {
      // One job per worker at a time. Never route the original text to ASR.
      return new Promise((resolve, reject) => {
        const id = "batch-" + ++seq;
        const timer = setTimeout(
          () => reject(new Error("Worker timed out")),
          120000,
        );
        worker.onerror = (event) => {
          clearTimeout(timer);
          reject(new Error(event.message));
        };
        worker.onmessage = ({ data }) => {
          if (
            data.id !== id ||
            !["ready", "result", "error"].includes(data.type)
          )
            return;
          clearTimeout(timer);
          if (data.type === "error")
            reject(new Error(data.message || data.error));
          else resolve(data);
        };
        worker.postMessage({ ...payload, id });
      });
    }
    async function decode(bytes) {
      const decoded = await new OfflineAudioContext(
        1,
        1,
        16000,
      ).decodeAudioData(bytes);
      return decoded.getChannelData(0);
    }
    const cafeteria = await decode(
      await (await fetch("/background.wav")).arrayBuffer(),
    );
    await send(speech, { type: "init" });
    const rms = (x) => Math.sqrt(x.reduce((p, v) => p + v * v, 0) / x.length);
    window.runItem = async ({ phrases, index, gender, conditions }) => {
      const offset = 16000 * (17 * index + (gender === "female" ? 0 : 7));
      const rows = [];
      for (const [role, text] of Object.entries(phrases)) {
        const wave = text
          ? await decode(
              (
                await send(voice, {
                  type: "synthesize",
                  text,
                  gender,
                  speed: 1,
                  wordSample: false,
                })
              ).wavBuffer,
            )
          : new Float32Array(16000);
        const level = text ? rms(wave) : 0.04;
        if (!Number.isFinite(level) || level <= 0) throw new Error("Empty TTS");
        const hash = [
          ...new Uint8Array(await crypto.subtle.digest("SHA-256", wave.buffer)),
        ]
          .map((x) => x.toString(16).padStart(2, "0"))
          .join("");
        for (const condition of conditions) {
          const hum = condition === "hum0";
          const noise = hum
            ? Float32Array.from(
                wave,
                (_, i) =>
                  Math.sin((2 * Math.PI * 100 * i) / 16000) +
                  0.5 * Math.sin((2 * Math.PI * 200 * i) / 16000),
              )
            : cafeteria.subarray(offset, offset + wave.length);
          if (noise.length !== wave.length) throw new Error("Short background");
          const mix =
            condition === "clean"
              ? 0
              : (level / rms(noise)) *
                (condition === "cafeteria10" ? Math.pow(10, -0.5) : 1);
          const samples = Float32Array.from(wave, (v, i) => v + mix * noise[i]);
          const peak = samples.reduce((a, v) => Math.max(a, Math.abs(v)), 0);
          const prepared = await prepareShortWordAudio(
            encodeMonoWav(samples, 16000, Math.min(1, 0.88 / (peak || 1))),
          );
          if (prepared && !prepared.pcm16k)
            throw new Error("Cannot decode PCM");
          const result = prepared
            ? await send(speech, {
                type: "transcribe",
                samples: prepared.pcm16k,
                sampleRate: 16000,
                interim: false,
              })
            : null;
          rows.push({
            role,
            condition,
            transcript: result?.text || "",
            filtered: !result,
            hash,
          });
        }
      }
      return rows;
    };
  });
  for (const gender of ["female", "male"]) {
    for (const job of jobs) {
      const takes = await page.evaluate((input) => window.runItem(input), {
        phrases: job.phrases,
        index: job.index,
        gender,
        conditions,
      });
      for (const { role, transcript, condition, filtered, hash } of takes) {
        const inPhrase = ["phrase", "otherPhrase", "omitted"].includes(role);
        const status = rules.classifyRetryTranscript(job.target, transcript, {
          contextPhrase: job.line,
          promptedPhrase: inPhrase ? job.line : null,
        });
        results.push({
          gender,
          index: job.index,
          kind: contrasts[Number(job.index >= 8)],
          role,
          condition,
          status,
          filtered,
          hash,
          printed:
            rules.normalizeShortWordTranscript(transcript) ===
            (inPhrase ? job.line : job.target),
          ask: rules.needsSpokenContext(job.target, transcript, job.line),
        });
      }
      console.error("Checked " + gender + " #" + (job.index + 1));
    }
  }
} finally {
  await browser.close();
  assert.deepEqual(unknown, []);
}
// Compare both recognition of intended targets and acceptance of variants.
// Paired rows share the same foreground clip across acoustic conditions.
function summarize(rows) {
  const out = {};
  for (const role of Object.keys(jobs[0].phrases)) {
    const takes = rows.filter((x) => x.role === role);
    const count = (f) => takes.filter(f).length;
    out[role] = {
      n: takes.length,
      matched: count((x) => x.status === "CORRECT"),
      verbatim: count((x) => x.printed),
      differs: count((x) => x.status === "INCORRECT"),
      unclear: count((x) => x.status === "UNCERTAIN"),
      empty: count((x) => x.status === "NOT_RECOGNIZED"),
      removed: count((x) => x.filtered),
      asksForContext: count((x) => x.ask),
    };
  }
  const delta = {};
  for (const [first, next] of [
    ["single", "phrase"],
    ["other", "otherPhrase"],
  ]) {
    const paired = rows
      .filter((r) => r.role === first)
      .map((r) => {
        const other = rows.find(
          (x) =>
            x.gender === r.gender &&
            x.index === r.index &&
            x.condition === r.condition &&
            x.role === next,
        );
        assert(other);
        return [r.status === "CORRECT", other.status === "CORRECT", r.ask];
      });
    delta[first] = {
      gained: paired.filter(([a, b]) => !a && b).length,
      lost: paired.filter(([a, b]) => a && !b).length,
      afterPrompt: paired.filter(([, b, ask]) => ask && b).length,
    };
  }
  return { roles: out, pairs: delta };
}
assert.equal(results.length, jobs.length * conditions.length * 2 * 6);
function groups(key, labels) {
  return Object.fromEntries(
    labels.map((label) => [
      label,
      summarize(results.filter((x) => x[key] === label)),
    ]),
  );
}
console.log(
  JSON.stringify(
    {
      study:
        "Synthetic Vietnamese retries. Variants refer to input spellings, not verified pronunciations. Descriptive, dependent draws.",
      model: b.MODEL_VERSION,
      browser: version,
      position: edges ? "edges" : "middle",
      promptCount: jobs.length,
      total: results.length,
      inputs: {
        cases: digest(JSON.stringify(jobs)),
        noise: digest(noise),
        voiceWorker: digest(tts),
        recognizer: digest(stt),
        conditionAudio: digest(shortAudio),
        synthesized: digest(results.map((x) => x.hash).join("")),
      },
      all: summarize(results),
      byNoise: groups("condition", conditions),
      byContrast: groups("kind", smoke ? contrasts.slice(0, 1) : contrasts),
      byVoice: groups("gender", ["female", "male"]),
    },
    null,
    2,
  ),
);
