/**
 * Dedicated Web Worker for On-Device Vietnamese Neural TTS using sherpa-onnx WASM
 * + piper-phonemize (eSpeak-NG Vietnamese phonemizer, 22,050 Hz, 6 tones preserved).
 *
 * Security & correctness invariants:
 * - Self-hosted WASM runtimes loaded from `/wasm/sherpa-tts/` (Apache-2.0, zero eval).
 * - Model weights downloaded on-demand per requested gender ("female" | "male") from
 *   CORS-safe Hugging Face Hub, SHA-256 verified, and cached in IndexedDB (`0` Vercel/Supabase egress).
 * - Strict gender isolation: Female and Male are separate physical ONNX models
 *   (vais1000-medium F0 ~235 Hz vs diemdam-medium F0 ~143 Hz), switching models explicitly
 *   when the requested gender changes.
 */

const IDB_NAME = "viread-wasm-tts-v1";
const IDB_STORE = "files";
const FETCH_TIMEOUT_MS = 60_000;
const ASSET_RETRY_DELAYS_MS = [0, 250, 900];
const ESPEAK_HF_BASE_URL =
  "https://huggingface.co/csukuangfj/vits-piper-vi_VN-vivos-x_low/resolve/main/espeak-ng-data";

const ESPEAK_FILES = [
  {
    rel: "phontab",
    expectedBytes: 55796,
    sha256: "886f3fa402cb0ba73d483aa8ad000af47a6b7cc06293c75a97913fba68a530f6",
  },
  {
    rel: "phonindex",
    expectedBytes: 39074,
    sha256: "3ca7b8fa3b42624e4b0f152707e7a39245fce569aa99ea47c055d9e622fcf0c4",
  },
  {
    rel: "phondata",
    expectedBytes: 550424,
    sha256: "4e0288957874029a8c3c9f41a8f517ad4bf18127046decbdd4b9d1d6807ce3a3",
  },
  {
    rel: "intonations",
    expectedBytes: 2040,
    sha256: "3f8af65fd3eda9759a10f021d61361c120871f463515229c925995c7f90918cc",
  },
  {
    rel: "vi_dict",
    expectedBytes: 52608,
    sha256: "bbf7cab4ba733b2f5d9d3b61eb1194ef745232fa3adebb4bc92456e948cb3722",
  },
  {
    rel: "en_dict",
    expectedBytes: 166944,
    sha256: "71bd330ba8a2e3e8076e631508208ef49449d6147c17b7bd2b4b1e1468292e35",
  },
  {
    rel: "lang/aav/vi",
    expectedBytes: 111,
    sha256: "3199c980f9e23a88a2aa693cd631bf4fcb0f3408c4272bc01b7ac0ff8e79d778",
  },
  {
    rel: "lang/aav/vi-VN-x-central",
    expectedBytes: 143,
    sha256: "b351f13c6ed0da37561df25f45579872ff9863920ad66b94e27327a2c611755b",
  },
  {
    rel: "lang/aav/vi-VN-x-south",
    expectedBytes: 142,
    sha256: "c0a0a2c894cd57b0bbacf9ef4efb8d89bfaf9feb164830e1539f599e7cc4e021",
  },
];

const VOICE_MODEL_CONFIGS = {
  female: {
    version: "vits-piper-vi_VN-vais1000-medium",
    baseUrl:
      "https://huggingface.co/csukuangfj/vits-piper-vi_VN-vais1000-medium/resolve/main",
    noiseScale: 0.5,
    noiseScaleW: 0.44,
    files: [
      {
        remoteName: "vi_VN-vais1000-medium.onnx",
        localName: "female_model.onnx",
        expectedBytes: 63201425,
        sha256:
          "7264e130a2f2e62c2dd586e3790ba054b669f9f72a2bdb2c0d60207136611576",
      },
      {
        remoteName: "tokens.txt",
        localName: "female_tokens.txt",
        expectedBytes: 921,
        sha256:
          "87c8ef66eae5473ed0cc0366b3964c736ca6c5f676c979522ea31234e47430b9",
      },
    ],
  },
  male: {
    version: "vits-piper-vi_VN-diemdam-medium",
    baseUrl:
      "https://huggingface.co/vnhellboy/vietnamese-piper-voices/resolve/main/vits-piper-vi_VN-diemdam-medium",
    noiseScale: 0.5,
    noiseScaleW: 0.44,
    files: [
      {
        remoteName: "vi_VN-diemdam-medium.onnx",
        localName: "male_model.onnx",
        expectedBytes: 63516182,
        sha256:
          "821096ee1f6d424fd9d1a0ff83fd851637e5ff880e8aaf3c5b53be87269a6e26",
      },
      {
        remoteName: "tokens.txt",
        localName: "male_tokens.txt",
        expectedBytes: 968,
        sha256:
          "e8a50ae0c75612d18cfcf3f90800dca79f961e3ed97f9574f3535194469187fd",
      },
    ],
  },
};

let scriptsLoaded = false;
let piperPromise = null;
let piperModule = null;
let ttsRuntimePromise = null;
let ttsRuntimeModule = null;
const ttsInstancesByGender = { female: null, male: null };
const loadPromisesByGender = { female: null, male: null };
let espeakAssetsPromise = null;
let wasmCreateChain = Promise.resolve();
let callbackSupported = true;
let loadEpoch = 0;
const activeFetchControllers = new Set();
const cancelledIds = new Set();
let activeHighPriorityCount = 0;
let highPriorityEpoch = 0;
const PHONICS_UNIT_CACHE_MAX = 320;
const PHONICS_UNIT_CACHE = new Map();
const PHONICS_WARMUP = {
  get: getCachedPhonicsUnit,
  set: setCachedPhonicsUnit,
};

function phonicsUnitsForRequest(scope) {
  // Private and unscoped requests may repeat the same syllable within the
  // lesson. Drop their samples as soon as the request finishes or is stopped.
  if (typeof scope !== "string" || !scope) return new Map();
  const scoped = (key) => JSON.stringify([scope, key]);
  return {
    get(key, isFinalBlend) {
      // Only the public warmup routine can populate the unscoped primitives.
      return (
        getCachedPhonicsUnit(scoped(key)) ??
        (isFinalBlend ? null : getCachedPhonicsUnit(key))
      );
    },
    set(key, samples) {
      setCachedPhonicsUnit(scoped(key), samples);
    },
  };
}

function buildPhonicsUnitCacheKey(
  gender,
  espeakVoice,
  unitSpeed,
  isFinalBlend,
  unitText,
) {
  return `${gender}|${espeakVoice}|${unitSpeed.toFixed(2)}|${isFinalBlend ? 1 : 0}|${unitText}`;
}

function getCachedPhonicsUnit(cacheKey) {
  if (!PHONICS_UNIT_CACHE.has(cacheKey)) return null;
  const cached = PHONICS_UNIT_CACHE.get(cacheKey);
  PHONICS_UNIT_CACHE.delete(cacheKey);
  PHONICS_UNIT_CACHE.set(cacheKey, cached);
  return cached;
}

function setCachedPhonicsUnit(cacheKey, samples) {
  if (PHONICS_UNIT_CACHE.has(cacheKey)) {
    PHONICS_UNIT_CACHE.delete(cacheKey);
  }
  PHONICS_UNIT_CACHE.set(cacheKey, samples);
  while (PHONICS_UNIT_CACHE.size > PHONICS_UNIT_CACHE_MAX) {
    const oldestKey = PHONICS_UNIT_CACHE.keys().next().value;
    if (oldestKey === undefined) break;
    PHONICS_UNIT_CACHE.delete(oldestKey);
  }
}

function yieldToWorkerEventLoop(delayMs = 0) {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function trackCancel(id) {
  if (!id) return;
  cancelledIds.add(id);
  if (cancelledIds.size > 256) {
    const first = cancelledIds.values().next().value;
    if (first !== undefined) cancelledIds.delete(first);
  }
}

function normalizeGender(gender) {
  return String(gender || "").toLowerCase() === "male" ? "male" : "female";
}

const WORKER_VIET_DIACRITIC_RE =
  /[àáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵđÀÁẢÃẠĂẰẮẲẴẶÂẦẤẨẪẬÈÉẺẼẸÊỀẾỂỄỆÌÍỈĨỊÒÓỎÕỌÔỒỐỔỖỘƠỜỚỞỠỢÙÚỦŨỤƯỪỨỬỮỰỲÝỶỸỴĐ]/u;

const WORKER_VIET_ONSETS = [
  "ngh",
  "ng",
  "nh",
  "ch",
  "gh",
  "gi",
  "kh",
  "ph",
  "qu",
  "th",
  "tr",
  "b",
  "c",
  "d",
  "đ",
  "g",
  "h",
  "k",
  "l",
  "m",
  "n",
  "p",
  "q",
  "r",
  "s",
  "t",
  "v",
  "x",
  "",
];
const WORKER_VIET_CODAS = ["nh", "ng", "ch", "c", "m", "n", "p", "t", ""];
const WORKER_VIET_VOWELS = new Set(
  "aeiouyàáảãạăằắẳẵặâầấẩẫậèéẻẽẹêềếểễệìíỉĩịòóỏõọôồốổỗộơờớởỡợùúủũụưừứửữựỳýỷỹỵ",
);

const WORKER_LATIN_LETTER_VIET = {
  A: "a",
  B: "bê",
  C: "xê",
  D: "đê",
  E: "e",
  F: "ép",
  G: "gờ",
  H: "hát",
  I: "i",
  J: "di",
  K: "ca",
  L: "lờ",
  M: "mờ",
  N: "nờ",
  O: "o",
  P: "pê",
  Q: "quy",
  R: "rờ",
  S: "ét",
  T: "tê",
  U: "u",
  V: "vê",
  W: "vê kép",
  X: "ích",
  Y: "i",
  Z: "dét",
};

const WORKER_KNOWN_UPPER_ACRONYMS = new Set([
  "AI",
  "TTS",
  "STT",
  "OCR",
  "API",
  "PDF",
  "USB",
  "SIM",
  "OTP",
  "QR",
  "WIFI",
  "LAN",
  "APK",
  "URL",
  "HTTP",
  "HTTPS",
  "CPU",
  "GPU",
  "RAM",
  "THCS",
  "THPT",
  "SGK",
  "NXB",
  "TV",
]);

const WORKER_KNOWN_FOREIGN_WORDS = {
  viread: "Vi Rít",
  readalong: "Rít Ơ Long",
  vietocr: "Việt Ô Xê Rờ",
  wifi: "oai phai",
  internet: "in tơ nét",
  email: "i meo",
  video: "vi đê ô",
  audio: "ô đi ô",
  camera: "ca mê ra",
  micro: "mi cờ rô",
  quiz: "qui",
  app: "áp",
  web: "uép",
  online: "on lai",
  offline: "ọp lai",
  flashcard: "phờ lát các",
  sticker: "xờ tích cơ",
  avatar: "a va ta",
  robot: "rô bốt",
  ok: "ô kê",
  okay: "ô kê",
  youtube: "diu túp",
  google: "gu gồ",
  android: "an roi",
  ipad: "ai pát",
  iphone: "ai phôn",
  zalo: "da lô",
  facebook: "phây búc",
  tiktok: "tích tóc",
  sherpa: "sơ pa",
  onnx: "on ích",
  wasm: "oa dầm",
  piper: "pai pơ",
  supabase: "xu pa bây",
  vercel: "vơ xeo",
  english: "tiếng anh",
  hello: "hê lô",
  bye: "bai",
};

function isWorkerVietnameseSyllable(word) {
  const raw = String(word || "").normalize("NFC");
  const lower = raw.toLowerCase();
  if (!lower || lower.length > 8) return false;
  if (/[fjwz]/u.test(lower)) return false;
  if (WORKER_VIET_DIACRITIC_RE.test(lower)) return true;
  if (
    raw === raw.toUpperCase() &&
    raw !== lower &&
    WORKER_KNOWN_UPPER_ACRONYMS.has(raw)
  ) {
    return false;
  }
  for (const onset of WORKER_VIET_ONSETS) {
    if (onset && !lower.startsWith(onset)) continue;
    const rest = lower.slice(onset.length);
    if (!rest) continue;
    for (const coda of WORKER_VIET_CODAS) {
      if (coda && !rest.endsWith(coda)) continue;
      const nucleus = coda ? rest.slice(0, rest.length - coda.length) : rest;
      if (!nucleus || nucleus.length > 3) continue;
      let allVowels = true;
      for (const ch of nucleus) {
        if (!WORKER_VIET_VOWELS.has(ch)) {
          allVowels = false;
          break;
        }
      }
      if (allVowels) return true;
    }
  }
  return false;
}

function spellAcronymVietnameseWorker(code) {
  return Array.from(String(code || "").toUpperCase())
    .map((ch) => WORKER_LATIN_LETTER_VIET[ch] || ch.toLowerCase())
    .join(" ");
}

function transliterateSingleForeignToken(token) {
  const upper = token.toUpperCase();
  const lower = token.toLowerCase();
  if (upper === "SGK") return "sách giáo khoa";
  if (upper === "NXB") return "nhà xuất bản";
  if (upper === "TV") return "ti vi";
  if (
    token === upper &&
    token !== lower &&
    WORKER_KNOWN_UPPER_ACRONYMS.has(upper)
  ) {
    return spellAcronymVietnameseWorker(upper);
  }
  if (Object.prototype.hasOwnProperty.call(WORKER_KNOWN_FOREIGN_WORDS, lower)) {
    return WORKER_KNOWN_FOREIGN_WORDS[lower];
  }
  if (isWorkerVietnameseSyllable(token)) {
    return token.length >= 2 && token === upper && token !== lower
      ? lower
      : token;
  }
  if (token.length <= 4 && /^[A-Z]+$/.test(token)) {
    return spellAcronymVietnameseWorker(token);
  }

  let out = lower
    .replace(/tion\b/g, "sần")
    .replace(/sion\b/g, "sần")
    .replace(/ment\b/g, "mừn")
    .replace(/ing\b/g, "inh")
    .replace(/igh(t)?/g, (_m, t) => (t ? "ai tờ" : "ai"))
    .replace(/wh([o])/g, "h$1")
    .replace(/wh/g, "qu")
    .replace(/sh/g, "x")
    .replace(/ck/g, "c")
    .replace(/f/g, "ph")
    .replace(/j/g, "gi")
    .replace(/z/g, "d")
    .replace(/w/g, "u")
    .replace(/([bcdfghklmnpqrstvx])\1+/g, "$1")
    .replace(/oo/g, "u")
    .replace(/ee/g, "i")
    .replace(/ea/g, "i")
    .replace(/ou/g, "ao")
    .replace(/ow/g, "ao")
    .replace(/ay\b/g, "ây")
    .replace(/([bcdfghklmnpqrstvx][aeiouy])e\b/g, "$1");

  out = out
    .replace(/^bl/, "bờ l")
    .replace(/^br/, "bờ r")
    .replace(/^cl/, "cờ l")
    .replace(/^cr/, "cờ r")
    .replace(/^dr/, "đờ r")
    .replace(/^fl/, "phờ l")
    .replace(/^fr/, "phờ r")
    .replace(/^gl/, "gờ l")
    .replace(/^gr/, "gờ r")
    .replace(/^pl/, "pờ l")
    .replace(/^pr/, "pờ r")
    .replace(/^sl/, "xờ l")
    .replace(/^sm/, "xờ m")
    .replace(/^sn/, "xờ n")
    .replace(/^sp/, "xờ p")
    .replace(/^st/, "xờ t")
    .replace(/^sc/, "xờ c")
    .replace(/^sk/, "xờ c");

  out = out
    .replace(/k\b/g, "c")
    .replace(/d\b/g, "t")
    .replace(/b\b/g, "p")
    .replace(/([^n])g\b/g, "$1c")
    .replace(/l\b/g, "ồ")
    .replace(/r\b/g, "ờ")
    .replace(/s\b/g, "t")
    .replace(/v\b/g, "vờ")
    .replace(/x\b/g, "xờ");

  if (!/[aeiouyà-ỹ]/u.test(out)) {
    return spellAcronymVietnameseWorker(token);
  }
  return out;
}

function sanitizeVietnameseTextForEspeak(rawText) {
  const nfc = String(rawText || "").normalize("NFC");
  if (!nfc) return "";
  return nfc.replace(/(?<!\d)\p{L}+(?!\d)/gu, (token) => {
    if (WORKER_VIET_DIACRITIC_RE.test(token)) {
      return token.length >= 2 &&
        token === token.toUpperCase() &&
        token !== token.toLowerCase()
        ? token.toLowerCase()
        : token;
    }
    const lower = token.toLowerCase();
    if (
      Object.prototype.hasOwnProperty.call(WORKER_KNOWN_FOREIGN_WORDS, lower)
    ) {
      return WORKER_KNOWN_FOREIGN_WORDS[lower];
    }
    if (isWorkerVietnameseSyllable(token)) {
      return token.length >= 2 &&
        token === token.toUpperCase() &&
        token !== token.toLowerCase()
        ? lower
        : token;
    }
    // Split CamelCase tokens like "ReadAlong" so each component transliterates cleanly
    if (/[a-z][A-Z]/.test(token)) {
      return token
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .split(/\s+/)
        .map((part) => transliterateSingleForeignToken(part))
        .join(" ");
    }
    return transliterateSingleForeignToken(token);
  });
}

function stripEspeakLangSwitchPhonemes(sentences) {
  if (!Array.isArray(sentences)) return [];
  const cleaned = [];
  for (const sentence of sentences) {
    if (!Array.isArray(sentence) || sentence.length === 0) continue;
    const out = [];
    for (let i = 0; i < sentence.length; i += 1) {
      const cp = sentence[i];
      if (cp === 40) {
        let closeIdx = -1;
        let validTag = true;
        for (let j = i + 1; j < sentence.length && j <= i + 16; j += 1) {
          const innerCp = sentence[j];
          if (innerCp === 41) {
            closeIdx = j;
            break;
          }
          const isTagChar =
            (innerCp >= 97 && innerCp <= 122) ||
            (innerCp >= 65 && innerCp <= 90) ||
            (innerCp >= 48 && innerCp <= 57) ||
            innerCp === 45 ||
            innerCp === 95;
          if (!isTagChar) {
            validTag = false;
            break;
          }
        }
        if (validTag && closeIdx > i + 1) {
          i = closeIdx;
          continue;
        }
      }
      if (cp === 32 && (out.length === 0 || out[out.length - 1] === 32)) {
        continue;
      }
      out.push(cp);
    }
    while (out.length > 0 && out[out.length - 1] === 32) {
      out.pop();
    }
    if (out.length > 0) {
      cleaned.push(out);
    }
  }
  return cleaned;
}

function phonemizePureVietnamese(piper, text, espeakVoice) {
  const safeText = sanitizeVietnameseTextForEspeak(text);
  const rawSentences = piper.phonemize(safeText, espeakVoice || "vi") || [];
  return stripEspeakLangSwitchPhonemes(rawSentences);
}

function resolveEspeakVoiceForRegion() {
  // Always lock eSpeak-NG to Northern "vi" to match Northern VITS acoustic models
  // (vais1000-medium / diemdam-medium); regional overrides distort vowels & tones.
  return "vi";
}

async function sha256Hex(arrayBuffer) {
  const digest = await self.crypto.subtle.digest("SHA-256", arrayBuffer);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function openModelsDb() {
  if (typeof self.indexedDB === "undefined") {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = self.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE, { keyPath: "key" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function readCachedRecord(db, key) {
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readonly");
      const req = tx.objectStore(IDB_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.onabort = () => resolve(null);
      tx.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writeCachedFile(db, key, modelVersion, buffer, verifiedSha256) {
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({
        key,
        modelVersion,
        byteLength: buffer.byteLength,
        verifiedSha256: verifiedSha256 || null,
        updatedAt: Date.now(),
        buffer,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function writeVerifiedManifest(db, version, specs) {
  if (!db) return;
  const files = {};
  for (const spec of specs) {
    files[spec.name] = {
      byteLength: spec.expectedBytes,
      sha256: spec.sha256,
      verified: true,
    };
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).put({
        key: `${version}/__manifest__`,
        modelVersion: version,
        updatedAt: Date.now(),
        files,
      });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function deleteCachedFile(db, key) {
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(IDB_STORE, "readwrite");
      tx.objectStore(IDB_STORE).delete(key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
      tx.onabort = () => resolve();
    } catch {
      resolve();
    }
  });
}

async function loadOrFetchVerifiedFile(
  db,
  cacheKey,
  modelVersion,
  fetchUrl,
  expectedBytes,
  expectedSha256,
  epoch,
) {
  if (epoch !== loadEpoch) {
    throw new Error("WASM TTS init disposed");
  }
  const cachedRec = await readCachedRecord(db, cacheKey);
  if (epoch !== loadEpoch) {
    throw new Error("WASM TTS init disposed");
  }
  const cached = cachedRec && cachedRec.buffer ? cachedRec.buffer : null;
  if (cached && cached.byteLength === expectedBytes) {
    if (cachedRec.verifiedSha256 === expectedSha256) {
      return new Uint8Array(cached);
    }
    const hash = await sha256Hex(cached);
    if (hash === expectedSha256) {
      await writeCachedFile(db, cacheKey, modelVersion, cached, expectedSha256);
      return new Uint8Array(cached);
    }
    await deleteCachedFile(db, cacheKey);
  }

  const controller =
    typeof AbortController === "function" ? new AbortController() : null;
  let timeoutId = null;
  let timedOut = false;
  if (controller) {
    activeFetchControllers.add(controller);
    if (typeof setTimeout === "function") {
      timeoutId = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, FETCH_TIMEOUT_MS);
    }
  }
  let buffer;
  try {
    for (const [attempt, delay] of ASSET_RETRY_DELAYS_MS.entries()) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      if (epoch !== loadEpoch || controller?.signal.aborted) {
        throw new Error("WASM TTS init disposed");
      }
      let status = 0;
      try {
        const resp = await fetch(fetchUrl, {
          mode: "cors",
          credentials: "omit",
          ...(attempt ? { cache: "reload" } : {}),
          ...(controller ? { signal: controller.signal } : {}),
        });
        status = resp.status;
        if (!resp.ok) throw new Error(`HTTP ${status}`);
        buffer = await resp.arrayBuffer();
        break;
      } catch (error) {
        const retryable =
          status === 0 ||
          status === 200 ||
          status === 403 ||
          status === 408 ||
          status === 429 ||
          status >= 500;
        if (
          !retryable ||
          controller?.signal.aborted ||
          attempt === ASSET_RETRY_DELAYS_MS.length - 1
        ) {
          throw new Error(
            `TTS asset fetch failed (${cacheKey}): ${String(error)}`,
          );
        }
      }
    }
  } catch (err) {
    if (timedOut) {
      throw new Error(`TTS asset fetch timed out (${cacheKey})`);
    }
    throw err;
  } finally {
    if (timeoutId !== null && typeof clearTimeout === "function") {
      clearTimeout(timeoutId);
    }
    if (controller) {
      activeFetchControllers.delete(controller);
    }
  }
  if (epoch !== loadEpoch) {
    throw new Error("WASM TTS init disposed");
  }
  if (buffer.byteLength !== expectedBytes) {
    throw new Error(
      `TTS asset size mismatch (${cacheKey}): got ${buffer.byteLength}, expected ${expectedBytes}`,
    );
  }
  const actualSha = await sha256Hex(buffer);
  if (actualSha !== expectedSha256) {
    throw new Error(`TTS asset SHA-256 mismatch for ${cacheKey}`);
  }
  await writeCachedFile(db, cacheKey, modelVersion, buffer, actualSha);
  return new Uint8Array(buffer);
}

async function finishModelAssetDownloads(tasks) {
  // Keep IndexedDB open until every successful asset has been written.
  return (await Promise.allSettled(tasks)).map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

function ensureRuntimeScriptsLoaded() {
  if (scriptsLoaded) return;
  importScripts(
    "/wasm/sherpa-tts/piper-phonemize-wasm-main-clean.js",
    "/wasm/sherpa-tts/sherpa-onnx-wasm-main-tts-clean.js",
    "/wasm/sherpa-tts/sherpa-onnx-tts.js",
  );
  scriptsLoaded = true;
}

async function ensurePiperReady(espeakAssets, epoch) {
  if (piperModule) return piperModule;
  if (piperPromise) return piperPromise;

  ensureRuntimeScriptsLoaded();
  piperPromise = new Promise((resolve, reject) => {
    try {
      let mod = null;
      mod = self.initPiperPhonemizeRuntime({
        locateFile: (file) => `/wasm/sherpa-tts/${file}`,
        preRun: [
          () => {
            const FS = mod.__exposeFS || mod.FS;
            FS.mkdirTree("/usr/share/espeak-ng-data/lang/aav");
            for (const { rel, bytes } of espeakAssets) {
              FS.writeFile(`/usr/share/espeak-ng-data/${rel}`, bytes);
            }
          },
        ],
        onRuntimeInitialized: () => {
          if (epoch !== loadEpoch) {
            reject(new Error("WASM TTS init disposed"));
            return;
          }
          try {
            const ret = mod.initialize();
            if (ret < 0) {
              reject(new Error(`espeak-ng init failed: ${ret}`));
              return;
            }
            piperModule = mod;
            resolve(mod);
          } catch (err) {
            reject(err);
          }
        },
        onAbort: (reason) =>
          reject(new Error(`Piper WASM aborted: ${String(reason || "")}`)),
      });
    } catch (err) {
      piperPromise = null;
      reject(err);
    }
  }).catch((err) => {
    piperPromise = null;
    throw err;
  });

  return piperPromise;
}

async function ensureTtsRuntimeReady(epoch) {
  if (ttsRuntimeModule) return ttsRuntimeModule;
  if (ttsRuntimePromise) return ttsRuntimePromise;

  ensureRuntimeScriptsLoaded();
  ttsRuntimePromise = new Promise((resolve, reject) => {
    try {
      const mod = self.initSherpaOnnxTtsRuntime({
        locateFile: (file) => `/wasm/sherpa-tts/${file}`,
        onRuntimeInitialized: () => {
          if (epoch !== loadEpoch) {
            reject(new Error("WASM TTS init disposed"));
            return;
          }
          ttsRuntimeModule = mod;
          resolve(mod);
        },
        onAbort: (reason) =>
          reject(new Error(`Sherpa TTS WASM aborted: ${String(reason || "")}`)),
      });
    } catch (err) {
      ttsRuntimePromise = null;
      reject(err);
    }
  }).catch((err) => {
    ttsRuntimePromise = null;
    throw err;
  });

  return ttsRuntimePromise;
}

async function ensureSharedEspeakAssets(epoch, genderForProgress) {
  if (piperModule) return [];
  if (espeakAssetsPromise) return espeakAssetsPromise;
  const p = (async () => {
    const db = await openModelsDb();
    try {
      let idx = 0;
      const assets = await finishModelAssetDownloads(
        ESPEAK_FILES.map(async (ef) => {
          const bytes = await loadOrFetchVerifiedFile(
            db,
            `espeak-ng-data/${ef.rel}`,
            "espeak-ng-data-vi-v1",
            `${ESPEAK_HF_BASE_URL}/${ef.rel}`,
            ef.expectedBytes,
            ef.sha256,
            epoch,
          );
          self.postMessage({
            type: "progress",
            stage: "loading-tts-model",
            gender: genderForProgress,
            file: ef.rel,
            index: Math.min(idx++, ESPEAK_FILES.length),
            total: ESPEAK_FILES.length + 2,
          });
          return { rel: ef.rel, bytes };
        }),
      );
      if (epoch === loadEpoch) {
        await writeVerifiedManifest(
          db,
          "espeak-ng-data-vi-v1",
          ESPEAK_FILES.map((f) => ({
            name: f.rel,
            expectedBytes: f.expectedBytes,
            sha256: f.sha256,
          })),
        );
      }
      return assets;
    } finally {
      if (db && typeof db.close === "function") {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  })().finally(() => {
    if (espeakAssetsPromise === p) {
      espeakAssetsPromise = null;
    }
  });
  espeakAssetsPromise = p;
  return p;
}

async function ensureTtsReadyForGender(rawGender) {
  const gender = normalizeGender(rawGender);
  if (ttsInstancesByGender[gender] && piperModule) {
    const readyGenders = ["female", "male"].filter((g) =>
      Boolean(ttsInstancesByGender[g]),
    );
    return {
      piper: piperModule,
      tts: ttsInstancesByGender[gender],
      gender,
      readyGenders,
    };
  }
  if (loadPromisesByGender[gender]) {
    return loadPromisesByGender[gender];
  }

  const epoch = loadEpoch;
  const spec = VOICE_MODEL_CONFIGS[gender];

  const pending = (async () => {
    const db = await openModelsDb();
    let espeakAssets = [];
    let modelAssets = [];
    try {
      const totalSteps =
        (!piperModule ? ESPEAK_FILES.length : 0) + spec.files.length;
      let progressIndex = !piperModule ? ESPEAK_FILES.length : 0;

      const modelPromise = finishModelAssetDownloads(
        spec.files.map(async (mf) => {
          self.postMessage({
            type: "progress",
            stage: "loading-tts-model",
            gender,
            file: mf.remoteName,
            index: Math.min(progressIndex++, totalSteps),
            total: totalSteps,
          });
          // Cache bytes under version/model.onnx to preserve existing IndexedDB warm entries.
          const bytes = await loadOrFetchVerifiedFile(
            db,
            `${spec.version}/${mf.localName.replace(/^(female|male)_/, "")}`,
            spec.version,
            `${spec.baseUrl}/${mf.remoteName}`,
            mf.expectedBytes,
            mf.sha256,
            epoch,
          );
          return { spec: mf, bytes };
        }),
      );

      [espeakAssets, modelAssets] = await finishModelAssetDownloads([
        ensureSharedEspeakAssets(epoch, gender),
        modelPromise,
      ]);

      if (epoch !== loadEpoch) {
        throw new Error("WASM TTS init disposed");
      }

      await writeVerifiedManifest(
        db,
        spec.version,
        spec.files.map((f) => ({
          name: f.localName.replace(/^(female|male)_/, ""),
          expectedBytes: f.expectedBytes,
          sha256: f.sha256,
        })),
      );
    } finally {
      if (db && typeof db.close === "function") {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }

    if (epoch !== loadEpoch) {
      throw new Error("WASM TTS init disposed");
    }

    const [piper, M] = await Promise.all([
      ensurePiperReady(espeakAssets, epoch),
      ensureTtsRuntimeReady(epoch),
    ]);

    if (epoch !== loadEpoch) {
      throw new Error("WASM TTS init disposed");
    }

    let releaseLock = null;
    const prevChain = wasmCreateChain;
    wasmCreateChain = new Promise((resolve) => {
      releaseLock = resolve;
    });
    await prevChain;

    let instance = null;
    try {
      if (epoch !== loadEpoch) {
        throw new Error("WASM TTS init disposed");
      }
      if (ttsInstancesByGender[gender]) {
        const readyGenders = ["female", "male"].filter((g) =>
          Boolean(ttsInstancesByGender[g]),
        );
        return {
          piper,
          tts: ttsInstancesByGender[gender],
          gender,
          readyGenders,
        };
      }
      const FS = M.__exposeFS || M.FS;
      const modelMemPath = `./model-${gender}.onnx`;
      const tokensMemPath = `./tokens-${gender}.txt`;
      for (const { spec: mf, bytes } of modelAssets) {
        const targetMemPath = mf.localName.endsWith(".onnx")
          ? modelMemPath
          : tokensMemPath;
        try {
          FS.unlink(targetMemPath);
        } catch {
          // Ignore if missing
        }
        FS.writeFile(targetMemPath, bytes);
      }

      const emptyModelPart = {
        model: "",
        voices: "",
        tokens: "",
        dataDir: "",
        lexicon: "",
        acousticModel: "",
        vocoder: "",
        encoder: "",
        decoder: "",
        lmFlow: "",
        lmMain: "",
        textConditioner: "",
        vocabJson: "",
        tokenScoresJson: "",
        durationPredictor: "",
        textEncoder: "",
        vectorEstimator: "",
        ttsJson: "",
        unicodeIndexer: "",
        voiceStyle: "",
        noiseScale: 0.667,
        noiseScaleW: 0.8,
        lengthScale: 1.0,
        featScale: 0.1,
        tShift: 0.5,
        targetRMS: 0.1,
        guidanceScale: 1.0,
        lang: "",
        voiceEmbeddingCacheCapacity: 50,
      };

      const customConfig = {
        offlineTtsModelConfig: {
          offlineTtsVitsModelConfig: {
            model: modelMemPath,
            lexicon: "",
            tokens: tokensMemPath,
            dataDir: "",
            noiseScale: spec.noiseScale,
            noiseScaleW: spec.noiseScaleW,
            lengthScale: 1.0,
          },
          offlineTtsMatchaModelConfig: emptyModelPart,
          offlineTtsKokoroModelConfig: emptyModelPart,
          offlineTtsKittenModelConfig: emptyModelPart,
          offlineTtsZipVoiceModelConfig: emptyModelPart,
          offlineTtsPocketModelConfig: emptyModelPart,
          offlineTtsSupertonicModelConfig: emptyModelPart,
          numThreads: 1,
          debug: 0,
          provider: "cpu",
        },
        ruleFsts: "",
        ruleFars: "",
        maxNumSentences: 1,
      };

      try {
        instance = self.createOfflineTts(M, customConfig);
      } catch (allocErr) {
        // Low-memory fallback: evict opposite gender ONNX session if resident and retry once.
        const otherGender = gender === "male" ? "female" : "male";
        if (ttsInstancesByGender[otherGender]) {
          try {
            ttsInstancesByGender[otherGender].free();
          } catch {
            // Ignore free error
          }
          ttsInstancesByGender[otherGender] = null;
          self.postMessage({ type: "evicted", gender: otherGender });
          instance = self.createOfflineTts(M, customConfig);
        } else {
          throw allocErr;
        }
      } finally {
        // Free ~63 MB weights copy from MEMFS immediately after ONNX Runtime session loads them.
        for (const memPath of [modelMemPath, tokensMemPath]) {
          try {
            FS.unlink(memPath);
          } catch {
            // Ignore cleanup failure
          }
        }
      }

      if (epoch !== loadEpoch) {
        try {
          instance.free();
        } catch {
          // Ignore cleanup failure
        }
        throw new Error("WASM TTS init disposed");
      }

      ttsInstancesByGender[gender] = instance;
      // Warm up WebAssembly/ONNX execution kernels right after model load so
      // the user's very first utterance does not pay cold +300-800ms JIT lag.
      try {
        const warmupPhonemes = phonemizePureVietnamese(piper, "a", "vi");
        if (warmupPhonemes.length > 0) {
          generateSamplesWithCancel(instance, warmupPhonemes, 1.0, null);
        }
      } catch {
        // Ignore warmup failure cleanly; real synthesis path remains intact.
      }
      const readyGenders = ["female", "male"].filter((g) =>
        Boolean(ttsInstancesByGender[g]),
      );
      return { piper, tts: instance, gender, readyGenders };
    } finally {
      if (releaseLock) releaseLock();
    }
  })().finally(() => {
    if (loadPromisesByGender[gender] === pending) {
      loadPromisesByGender[gender] = null;
    }
  });

  loadPromisesByGender[gender] = pending;
  return pending;
}

function generateSamplesWithCancel(tts, phonemeCodepoints, speed, reqId) {
  if (reqId && cancelledIds.has(reqId)) {
    throw new Error("WASM TTS cancelled");
  }
  if (callbackSupported) {
    try {
      const out = tts.generateWithConfig("", {
        phonemeCodepoints,
        sid: 0,
        speed,
        callback: () => (reqId && cancelledIds.has(reqId) ? 0 : 1),
      });
      if (reqId && cancelledIds.has(reqId)) {
        throw new Error("WASM TTS cancelled");
      }
      return out;
    } catch (err) {
      if (reqId && cancelledIds.has(reqId)) {
        throw new Error("WASM TTS cancelled");
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/failed to generate audio/i.test(msg)) {
        throw err;
      }
      callbackSupported = false;
    }
  }
  const fallbackOut = tts.generateWithConfig("", {
    phonemeCodepoints,
    sid: 0,
    speed,
  });
  if (reqId && cancelledIds.has(reqId)) {
    throw new Error("WASM TTS cancelled");
  }
  return fallbackOut;
}

function activeSpeechRms(samples, start, end, sampleRate, dcMean) {
  const frameSize = Math.max(1, Math.round(sampleRate * 0.02));
  let rmsSum = 0;
  let activeFrames = 0;
  for (let frame = start; frame < end; frame += frameSize) {
    const stop = Math.min(end, frame + frameSize);
    let sumSquares = 0;
    for (let i = frame; i < stop; i += 1) {
      const centered = samples[i] - dcMean;
      sumSquares += centered * centered;
    }
    const rms = Math.sqrt(sumSquares / (stop - frame));
    if (rms >= 0.015) {
      rmsSum += rms;
      activeFrames += 1;
    }
  }
  return activeFrames ? rmsSum / activeFrames : 0;
}

function trimAndNormalizeFloat32(rawSamples, sampleRate, options = {}) {
  const sr = sampleRate > 0 ? sampleRate : 22050;
  const threshold =
    typeof options.threshold === "number" ? options.threshold : 0.0025;
  const leadSec = typeof options.leadSec === "number" ? options.leadSec : 0.035;
  const tailSec = typeof options.tailSec === "number" ? options.tailSec : 0.055;
  const fadeSec = typeof options.fadeSec === "number" ? options.fadeSec : 0.008;
  const targetPeak =
    typeof options.targetPeak === "number" ? options.targetPeak : 0.82;
  const maxGain = typeof options.maxGain === "number" ? options.maxGain : 2.6;
  const extraGain =
    typeof options.extraGain === "number" ? options.extraGain : 1.0;

  let firstActive = 0;
  while (
    firstActive < rawSamples.length &&
    Math.abs(rawSamples[firstActive]) < threshold
  ) {
    firstActive += 1;
  }
  let lastActive = rawSamples.length - 1;
  while (
    lastActive > firstActive &&
    Math.abs(rawSamples[lastActive]) < threshold
  ) {
    lastActive -= 1;
  }

  // Keep real quiet consonants and breath releases around the detected vowel.
  // The previous hard threshold replaced these samples with digital silence;
  // fading the now-exposed vowel also weakened its attack.
  const startIdx =
    firstActive < lastActive
      ? Math.max(0, firstActive - Math.round(sr * 0.06))
      : 0;
  const endIdx =
    firstActive < lastActive
      ? Math.min(rawSamples.length, lastActive + 1 + Math.round(sr * 0.08))
      : rawSamples.length;
  const activeLen = Math.max(0, endIdx - startIdx);
  const leadSamples = Math.max(
    0,
    Math.round(sr * leadSec) - (firstActive - startIdx),
  );
  const tailSamples = Math.max(
    0,
    Math.round(sr * tailSec) - (endIdx - lastActive - 1),
  );
  const totalSamples = Math.max(1, leadSamples + activeLen + tailSamples);
  const out = new Float32Array(totalSamples);
  if (activeLen === 0) {
    return out;
  }

  let sum = 0;
  for (let i = 0; i < activeLen; i += 1) {
    sum += rawSamples[startIdx + i];
  }
  const dcMean = sum / activeLen;
  let maxAbs = 0;
  for (let i = 0; i < activeLen; i += 1) {
    const centered = Math.abs(rawSamples[startIdx + i] - dcMean);
    if (centered > maxAbs) maxAbs = centered;
  }
  const peakGain =
    maxAbs > 0.005 ? Math.min(maxGain, (targetPeak / maxAbs) * extraGain) : 1.0;
  const rms = options.targetRms
    ? activeSpeechRms(rawSamples, startIdx, endIdx, sr, dcMean)
    : 0;
  const gain = options.targetRms
    ? Math.min(peakGain, rms > 0 ? options.targetRms / rms : 1)
    : peakGain;
  const fadeSamples = Math.min(
    Math.max(1, Math.round(sr * fadeSec)),
    Math.floor(activeLen / 4),
  );

  for (let i = 0; i < activeLen; i += 1) {
    let s = (rawSamples[startIdx + i] - dcMean) * gain;
    if (fadeSamples > 0) {
      if (i < fadeSamples) {
        s *= 0.5 * (1 - Math.cos((Math.PI * (i + 1)) / fadeSamples));
      } else if (i >= activeLen - fadeSamples) {
        s *= 0.5 * (1 - Math.cos((Math.PI * (activeLen - i)) / fadeSamples));
      }
    }
    if (s >= 1) s = 1;
    else if (s <= -1) s = -1;
    out[leadSamples + i] = s;
  }
  return out;
}

function encodeWavFromFloat32(rawSamples, sampleRate, normalizeOpts = {}) {
  const sr = sampleRate > 0 ? sampleRate : 22050;
  const normalizedSamples = normalizeOpts.preNormalized
    ? rawSamples
    : trimAndNormalizeFloat32(rawSamples, sr, normalizeOpts);
  const totalSamples = Math.max(1, normalizedSamples.length);
  const pcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i += 1) {
    let s = i < normalizedSamples.length ? normalizedSamples[i] : 0;
    if (s >= 1) s = 1;
    else if (s <= -1) s = -1;
    pcm[i] = Math.round(s * 32767);
  }

  const buffer = new ArrayBuffer(44 + totalSamples * 2);
  const view = new DataView(buffer);
  view.setUint32(0, 0x46464952, true); // RIFF
  view.setUint32(4, 36 + totalSamples * 2, true);
  view.setUint32(8, 0x45564157, true); // WAVE
  view.setUint32(12, 0x20746d66, true); // fmt
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sr, true);
  view.setUint32(28, sr * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  view.setUint32(36, 0x61746164, true); // data
  view.setUint32(40, totalSamples * 2, true);

  let offset = 44;
  for (let i = 0; i < totalSamples; i += 1) {
    view.setInt16(offset, pcm[i], true);
    offset += 2;
  }
  return {
    wavBuffer: buffer,
    durationSeconds: Number((totalSamples / sr).toFixed(3)),
  };
}

function splitPhonicsStepUnits(step) {
  const cleanedStepText = String((step && step.spokenText) || "")
    .normalize("NFC")
    .replace(/[.!?…]+$/g, "")
    .trim();
  if (step.kind === "context_phrase" || step.kind === "whole_syllable") {
    return cleanedStepText ? [cleanedStepText] : [];
  }
  return cleanedStepText
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

function phonicsComponentSpeed(speed) {
  return Math.max(0.64, Math.min(1.3, speed * 0.92));
}

function phonicsStepGapMs(step) {
  const requested = Number(step.pauseAfterMs);
  return Math.min(
    130,
    Math.max(0, Number.isFinite(requested) ? requested : 130),
  );
}

function synthesizePhonicsUnitFloat32(
  piper,
  tts,
  espeakVoice,
  gender,
  unitText,
  unitSpeed,
  isFinalBlend,
  sr,
  reqId,
  unitCache,
) {
  const normalizedUnit = String(unitText || "")
    .normalize("NFC")
    .trim();
  if (!normalizedUnit) {
    return null;
  }
  const unitKey = buildPhonicsUnitCacheKey(
    gender,
    espeakVoice,
    unitSpeed,
    isFinalBlend,
    normalizedUnit,
  );
  const cached = unitCache.get(unitKey, isFinalBlend);
  if (cached) {
    return cached;
  }
  if (reqId && cancelledIds.has(reqId)) {
    throw new Error("WASM TTS cancelled");
  }
  const phonemeCodepoints = phonemizePureVietnamese(
    piper,
    normalizedUnit,
    espeakVoice,
  );
  if (phonemeCodepoints.length === 0) {
    throw new Error("WASM phonics unit has no phonemes");
  }
  const generated = generateSamplesWithCancel(
    tts,
    phonemeCodepoints,
    unitSpeed,
    reqId,
  );
  // Never cache or play a missing letter/rhyme as successful spelling. Let the
  // player try a complete fallback lesson when the model cannot voice a unit.
  let peak = 0;
  for (const sample of generated.samples) {
    if (!Number.isFinite(sample))
      throw new Error("WASM phonics unit produced invalid audio");
    peak = Math.max(peak, Math.abs(sample));
  }
  if (peak <= 0.00001)
    throw new Error("WASM phonics unit produced silent audio");
  const normSamples = trimAndNormalizeFloat32(
    generated.samples,
    generated.sampleRate || sr,
    {
      leadSec: 0.012,
      tailSec: 0.018,
      fadeSec: 0.008,
      targetRms: 0.14,
      targetPeak: 0.84,
      maxGain: 2.4,
    },
  );
  unitCache.set(unitKey, normSamples);
  return normSamples;
}

function buildPhonicsStepSegments(
  piper,
  tts,
  espeakVoice,
  gender,
  step,
  speed,
  sr,
  reqId,
  unitCache,
) {
  const units = splitPhonicsStepUnits(step);
  if (!units.length) throw new Error("WASM phonics step has no spoken units");
  const segments = [];
  const unitStarts = [];
  let sampleCount = 0;

  for (let uIdx = 0; uIdx < units.length; uIdx += 1) {
    if (reqId && cancelledIds.has(reqId)) {
      throw new Error("WASM TTS cancelled");
    }
    const unitText = units[uIdx];
    const isFinalBlend = step.kind !== "lead_unit" && uIdx === units.length - 1;
    const unitSpeed = isFinalBlend ? speed : phonicsComponentSpeed(speed);
    const normSamples = synthesizePhonicsUnitFloat32(
      piper,
      tts,
      espeakVoice,
      gender,
      unitText,
      unitSpeed,
      isFinalBlend,
      sr,
      reqId,
      unitCache,
    );
    if (!normSamples) {
      continue;
    }
    const firstAudible = normSamples.findIndex(
      (sample) => Math.abs(sample) >= 0.008,
    );
    unitStarts.push(sampleCount + Math.max(0, firstAudible));
    segments.push(normSamples);
    sampleCount += normSamples.length;

    if (uIdx < units.length - 1) {
      const gapSec = uIdx + 1 === units.length - 1 ? 0.1 : 0.075;
      const gapSamples = Math.max(1, Math.round(sr * gapSec));
      segments.push(new Float32Array(gapSamples));
      sampleCount += gapSamples;
    }
  }

  return { segments, sampleCount, unitStarts };
}

function synthesizePhonicsStepWav(
  piper,
  tts,
  espeakVoice,
  gender,
  step,
  sIdx,
  totalSteps,
  speed,
  sr,
  reqId,
  unitCache,
) {
  const { segments, sampleCount, unitStarts } = buildPhonicsStepSegments(
    piper,
    tts,
    espeakVoice,
    gender,
    step,
    speed,
    sr,
    reqId,
    unitCache,
  );
  const tailMs = sIdx < totalSteps - 1 ? phonicsStepGapMs(step) : 0;
  const totalSamples = Math.max(
    1,
    sampleCount + Math.round((sr * tailMs) / 1000),
  );
  const combined = new Float32Array(totalSamples);
  let writeOffset = 0;
  for (const seg of segments) {
    combined.set(seg, writeOffset);
    writeOffset += seg.length;
  }
  return {
    ...encodeWavFromFloat32(combined, sr, { preNormalized: true }),
    unitStarts: unitStarts.map((sample) => sample / sr),
  };
}

self.onmessage = async (event) => {
  const msg = event.data;
  if (!msg || typeof msg !== "object") return;

  if (msg.type === "cancel") {
    trackCancel(msg.id);
    return;
  }

  if (msg.type === "dispose") {
    loadEpoch += 1;
    activeHighPriorityCount = 0;
    highPriorityEpoch += 1;
    PHONICS_UNIT_CACHE.clear();
    for (const controller of activeFetchControllers) {
      try {
        controller.abort();
      } catch {
        // Ignore
      }
    }
    activeFetchControllers.clear();
    for (const gKey of ["female", "male"]) {
      if (ttsInstancesByGender[gKey]) {
        try {
          ttsInstancesByGender[gKey].free();
        } catch {
          // Ignore
        }
        ttsInstancesByGender[gKey] = null;
      }
    }
    loadPromisesByGender.female = null;
    loadPromisesByGender.male = null;
    espeakAssetsPromise = null;
    self.postMessage({ type: "disposed", id: msg.id });
    return;
  }

  if (msg.type === "init") {
    const id = msg.id;
    try {
      const { gender, readyGenders } = await ensureTtsReadyForGender(
        msg.gender,
      );
      self.postMessage({ type: "ready", id, gender, readyGenders });
    } catch (err) {
      self.postMessage({
        type: "error",
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  if (msg.type === "warm_phonics_units") {
    const id = msg.id;
    const warmStartEpoch = highPriorityEpoch;
    if (cancelledIds.has(id) || activeHighPriorityCount > 0) {
      cancelledIds.delete(id);
      self.postMessage({
        type: "warm_done",
        id,
        warmedCount: 0,
        completed: false,
      });
      return;
    }
    let warmedCount = 0;
    let completed = true;
    try {
      const rawUnits = Array.isArray(msg.units) ? msg.units : [];
      const uniqueUnits = Array.from(
        new Set(
          rawUnits
            .map((u) =>
              String(u || "")
                .normalize("NFC")
                .trim(),
            )
            .filter(Boolean),
        ),
      );
      if (uniqueUnits.length === 0) {
        self.postMessage({
          type: "warm_done",
          id,
          warmedCount: 0,
          completed: true,
        });
        return;
      }
      const speedRaw = Number(msg.speed);
      const speed =
        Number.isFinite(speedRaw) && speedRaw >= 0.65 && speedRaw <= 1.5
          ? speedRaw
          : 1.0;
      const { piper, tts, gender } = await ensureTtsReadyForGender(msg.gender);
      const sr = tts.sampleRate || 22050;
      const espeakVoice = resolveEspeakVoiceForRegion(msg.region);
      const unitSpeed = phonicsComponentSpeed(speed);
      const useIdbPack = uniqueUnits.length >= 20;
      const idbWarmKey = `phonics-units-v4/${gender}/${espeakVoice}/${unitSpeed.toFixed(3)}`;

      if (useIdbPack) {
        let db = null;
        try {
          db = await openModelDb();
          const saved = db ? await idbGet(db, idbWarmKey) : null;
          if (saved && Array.isArray(saved.entries)) {
            for (const item of saved.entries) {
              if (
                Array.isArray(item) &&
                typeof item[0] === "string" &&
                item[1] instanceof Float32Array
              ) {
                setCachedPhonicsUnit(
                  buildPhonicsUnitCacheKey(
                    gender,
                    espeakVoice,
                    unitSpeed,
                    false,
                    item[0],
                  ),
                  item[1],
                );
              }
            }
          }
        } catch {
          // Ignore IDB read errors cleanly
        } finally {
          try {
            if (db) db.close();
          } catch {
            // Ignore close errors
          }
        }
      }

      let newlySynthesized = 0;
      for (let i = 0; i < uniqueUnits.length; i += 1) {
        if (
          cancelledIds.has(id) ||
          activeHighPriorityCount > 0 ||
          highPriorityEpoch !== warmStartEpoch
        ) {
          completed = false;
          break;
        }
        const unitText = uniqueUnits[i];
        const cacheKey = buildPhonicsUnitCacheKey(
          gender,
          espeakVoice,
          unitSpeed,
          false,
          unitText,
        );
        const alreadyCached = PHONICS_UNIT_CACHE.has(cacheKey);
        const samples = synthesizePhonicsUnitFloat32(
          piper,
          tts,
          espeakVoice,
          gender,
          unitText,
          unitSpeed,
          false,
          sr,
          id,
          PHONICS_WARMUP,
        );
        if (samples && !alreadyCached) {
          warmedCount += 1;
          newlySynthesized += 1;
        }
        if (!alreadyCached && i < uniqueUnits.length - 1) {
          await yieldToWorkerEventLoop(6);
        }
      }

      if (useIdbPack && completed && newlySynthesized > 0) {
        let db = null;
        try {
          db = await openModelDb();
          if (db) {
            const entries = [];
            for (const u of uniqueUnits) {
              const cachedSamples = getCachedPhonicsUnit(
                buildPhonicsUnitCacheKey(
                  gender,
                  espeakVoice,
                  unitSpeed,
                  false,
                  u,
                ),
              );
              if (cachedSamples) {
                entries.push([u, cachedSamples]);
              }
            }
            if (entries.length > 0) {
              await idbPut(db, { key: idbWarmKey, entries });
            }
          }
        } catch {
          // Ignore IDB write errors cleanly
        } finally {
          try {
            if (db) db.close();
          } catch {
            // Ignore close errors
          }
        }
      }
    } catch {
      completed = false;
    } finally {
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        completed = false;
      }
    }
    self.postMessage({
      type: "warm_done",
      id,
      warmedCount,
      completed,
    });
    return;
  }

  if (msg.type === "synthesize_phonics_stream") {
    const id = msg.id;
    const unitCache = phonicsUnitsForRequest(msg.unitCacheScope);
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }
    const isHighPriority = msg.priority !== "low";
    if (isHighPriority) {
      activeHighPriorityCount += 1;
      highPriorityEpoch += 1;
    }
    try {
      const steps = Array.isArray(msg.steps) ? msg.steps : [];
      if (steps.length === 0) {
        throw new Error("Phonics steps are empty");
      }
      const speedRaw = Number(msg.speed);
      const speed =
        Number.isFinite(speedRaw) && speedRaw >= 0.65 && speedRaw <= 1.5
          ? speedRaw
          : 1.0;

      const { piper, tts, gender, readyGenders } =
        await ensureTtsReadyForGender(msg.gender);
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }

      const sr = tts.sampleRate || 22050;
      const espeakVoice = resolveEspeakVoiceForRegion(msg.region);

      for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
        while (
          !isHighPriority &&
          activeHighPriorityCount > 0 &&
          !cancelledIds.has(id)
        ) {
          await yieldToWorkerEventLoop(15);
        }
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return;
        }
        const step = steps[sIdx] || {};
        const stepT0 = self.performance ? self.performance.now() : Date.now();
        const { wavBuffer, durationSeconds, unitStarts } =
          synthesizePhonicsStepWav(
            piper,
            tts,
            espeakVoice,
            gender,
            step,
            sIdx,
            steps.length,
            speed,
            sr,
            id,
            unitCache,
          );
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return;
        }
        const synthMs = Number(
          (
            (self.performance ? self.performance.now() : Date.now()) - stepT0
          ).toFixed(2),
        );
        const pauseAfterMs =
          typeof step.pauseAfterMs === "number" &&
          Number.isFinite(step.pauseAfterMs)
            ? step.pauseAfterMs
            : 380;
        self.postMessage(
          {
            type: "phonics_step",
            id,
            stepIndex: typeof step.index === "number" ? step.index : sIdx,
            sequenceIndex: sIdx,
            totalSteps: steps.length,
            gender,
            readyGenders,
            sampleRate: sr,
            durationSeconds,
            pauseAfterMs,
            unitStarts,
            synthMs,
            wavBuffer,
          },
          [wavBuffer],
        );
        if (sIdx < steps.length - 1) {
          await yieldToWorkerEventLoop(isHighPriority ? 0 : 8);
        }
      }

      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      self.postMessage({
        type: "phonics_stream_done",
        id,
        gender,
        readyGenders,
      });
    } catch (err) {
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      self.postMessage({
        type: "error",
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (isHighPriority) {
        activeHighPriorityCount = Math.max(0, activeHighPriorityCount - 1);
      }
    }
    return;
  }

  if (msg.type === "synthesize_phonics") {
    const id = msg.id;
    const unitCache = phonicsUnitsForRequest(msg.unitCacheScope);
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }
    const isHighPriority = msg.priority !== "low";
    if (isHighPriority) {
      activeHighPriorityCount += 1;
      highPriorityEpoch += 1;
    }
    try {
      const steps = Array.isArray(msg.steps) ? msg.steps : [];
      if (steps.length === 0) {
        throw new Error("Phonics steps are empty");
      }
      const speedRaw = Number(msg.speed);
      const speed =
        Number.isFinite(speedRaw) && speedRaw >= 0.65 && speedRaw <= 1.5
          ? speedRaw
          : 1.0;

      const { piper, tts, gender, readyGenders } =
        await ensureTtsReadyForGender(msg.gender);
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }

      const sr = tts.sampleRate || 22050;
      const espeakVoice = resolveEspeakVoiceForRegion(msg.region);
      const segments = [];
      let totalSampleCount = 0;
      const stepTimings = [];
      const t0 = self.performance ? self.performance.now() : Date.now();

      for (let sIdx = 0; sIdx < steps.length; sIdx += 1) {
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return;
        }
        const step = steps[sIdx] || {};
        const stepStartSample = totalSampleCount;
        const {
          segments: stepSegs,
          sampleCount: stepSamples,
          unitStarts,
        } = buildPhonicsStepSegments(
          piper,
          tts,
          espeakVoice,
          gender,
          step,
          speed,
          sr,
          id,
          unitCache,
        );
        for (const seg of stepSegs) {
          segments.push(seg);
        }
        totalSampleCount += stepSamples;

        const stepEndSample = totalSampleCount;
        stepTimings.push({
          index: typeof step.index === "number" ? step.index : sIdx,
          startSec: Number((stepStartSample / sr).toFixed(3)),
          endSec: Number((stepEndSample / sr).toFixed(3)),
          unitStarts: unitStarts.map((sample) => sample / sr),
        });

        if (sIdx < steps.length - 1) {
          const pauseSamples = Math.round((phonicsStepGapMs(step) / 1000) * sr);
          segments.push(new Float32Array(pauseSamples));
          totalSampleCount += pauseSamples;
        }
      }

      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }

      const combined = new Float32Array(Math.max(1, totalSampleCount));
      let writeOffset = 0;
      for (const seg of segments) {
        combined.set(seg, writeOffset);
        writeOffset += seg.length;
      }

      const { wavBuffer, durationSeconds } = encodeWavFromFloat32(
        combined,
        sr,
        { preNormalized: true },
      );
      const synthMs = Number(
        ((self.performance ? self.performance.now() : Date.now()) - t0).toFixed(
          2,
        ),
      );
      self.postMessage(
        {
          type: "phonics_result",
          id,
          gender,
          readyGenders,
          sampleRate: sr,
          durationSeconds,
          synthMs,
          stepTimings,
          wavBuffer,
        },
        [wavBuffer],
      );
    } catch (err) {
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      self.postMessage({
        type: "error",
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (isHighPriority) {
        activeHighPriorityCount = Math.max(0, activeHighPriorityCount - 1);
      }
    }
    return;
  }

  if (msg.type === "synthesize") {
    const id = msg.id;
    if (cancelledIds.has(id)) {
      cancelledIds.delete(id);
      return;
    }
    const isHighPriority = msg.priority !== "low";
    if (isHighPriority) {
      activeHighPriorityCount += 1;
      highPriorityEpoch += 1;
    }
    try {
      const rawText = typeof msg.text === "string" ? msg.text.trim() : "";
      if (!rawText) {
        throw new Error("TTS text is empty");
      }
      const speedRaw = Number(msg.speed);
      const speed =
        Number.isFinite(speedRaw) && speedRaw >= 0.65 && speedRaw <= 1.5
          ? speedRaw
          : 1.0;
      const isWordSample = Boolean(msg.wordSample);

      const { piper, tts, gender, readyGenders } =
        await ensureTtsReadyForGender(msg.gender);
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }

      const sr = tts.sampleRate || 22050;
      const espeakVoice = resolveEspeakVoiceForRegion(msg.region);
      const effectiveSpeed = isWordSample
        ? Math.max(0.62, Math.min(1.3, speed * 0.8))
        : Math.max(0.68, Math.min(1.4, speed * 0.92));
      const pauseScale = 1 / Math.max(0.78, Math.sqrt(speed));

      // Split into prosody units preserving Vietnamese punctuation & line-break pauses
      const prosodyUnits = [];
      const lines = rawText.replace(/\r\n?/g, "\n").split("\n");
      const BREATH_CONNECTORS = new Set([
        "nhưng",
        "vì",
        "nên",
        "để",
        "khi",
        "rồi",
        "mà",
        "tuy",
        "hoặc",
      ]);

      for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
        const line = lines[lIdx].trim();
        if (!line) continue;
        const isLastLine = lIdx === lines.length - 1;
        // Match clauses ending in ellipsis, sentence-end, or minor punctuation
        const clauseRe = /([^.?!,;:–—…]+?)(\.{3,}|…|[.?!]+|[,;:–—]+|$)/gu;
        let match;
        const lineParts = [];
        while ((match = clauseRe.exec(line)) !== null) {
          const body = (match[1] || "").trim();
          const punc = (match[2] || "").trim();
          if (!body) continue;
          let pauseSec = 0;
          if (/^(?:\.{3,}|…)$/u.test(punc)) {
            pauseSec = 0.4;
          } else if (/^[.?!]+$/u.test(punc)) {
            pauseSec = 0.5;
          } else if (/^[,;:–—]+$/u.test(punc)) {
            pauseSec = 0.28;
          }
          // With a trailing comma the female model can substitute a filler
          // for a one-syllable cue. Keep the original pause above, but give
          // the phonemizer a complete short utterance instead.
          const spokenPunctuation =
            gender === "female" &&
            /^[,;:–—]+$/u.test(punc) &&
            body.split(/\s+/u).length <= 2
              ? "."
              : punc;
          lineParts.push({
            text: body + spokenPunctuation,
            pauseSec,
          });
        }
        if (!isLastLine && lineParts.length > 0) {
          lineParts[lineParts.length - 1].pauseSec = Math.max(
            lineParts[lineParts.length - 1].pauseSec,
            0.65,
          );
        }
        for (const item of lineParts) {
          const words = item.text.split(/\s+/u).filter(Boolean);
          if (!isWordSample && words.length >= 13) {
            let chunkWords = [];
            for (let wIdx = 0; wIdx < words.length; wIdx += 1) {
              const cleanW = words[wIdx]
                .replace(/^[^\p{L}]+|[^\p{L}]+$/gu, "")
                .toLowerCase();
              const remaining = words.length - wIdx;
              if (
                chunkWords.length >= 9 &&
                remaining >= 4 &&
                BREATH_CONNECTORS.has(cleanW)
              ) {
                prosodyUnits.push({
                  text: chunkWords.join(" "),
                  pauseSec: 0.2,
                });
                chunkWords = [words[wIdx]];
              } else {
                chunkWords.push(words[wIdx]);
              }
            }
            if (chunkWords.length > 0) {
              prosodyUnits.push({
                text: chunkWords.join(" "),
                pauseSec: item.pauseSec,
              });
            }
          } else {
            prosodyUnits.push(item);
          }
        }
      }

      if (prosodyUnits.length === 0) {
        prosodyUnits.push({ text: rawText, pauseSec: 0 });
      }

      const t0 = self.performance ? self.performance.now() : Date.now();
      const leadSamples = Math.round(sr * 0.025);
      const tailSamples = Math.round(sr * 0.055);
      const segments = [new Float32Array(leadSamples)];
      let totalSampleCount = leadSamples;
      let generatedAny = false;

      for (let uIdx = 0; uIdx < prosodyUnits.length; uIdx += 1) {
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return;
        }
        const unit = prosodyUnits[uIdx];
        const phonemeCodepoints = phonemizePureVietnamese(
          piper,
          unit.text,
          espeakVoice,
        );
        if (phonemeCodepoints.length === 0) continue;

        const generated = generateSamplesWithCancel(
          tts,
          phonemeCodepoints,
          effectiveSpeed,
          id,
        );
        if (cancelledIds.has(id)) {
          cancelledIds.delete(id);
          return;
        }
        const unitSamples = trimAndNormalizeFloat32(
          generated.samples,
          generated.sampleRate || sr,
          {
            leadSec: 0.012,
            tailSec: 0.022,
            fadeSec: 0.008,
            targetPeak: 0.84,
            maxGain: 2.6,
          },
        );
        segments.push(unitSamples);
        totalSampleCount += unitSamples.length;
        generatedAny = true;

        if (uIdx < prosodyUnits.length - 1 && unit.pauseSec > 0) {
          const gapSamples = Math.max(
            1,
            Math.round(sr * unit.pauseSec * pauseScale),
          );
          segments.push(new Float32Array(gapSamples));
          totalSampleCount += gapSamples;
        }
      }

      if (!generatedAny) {
        throw new Error("Vietnamese phonemization produced no phonemes");
      }

      segments.push(new Float32Array(tailSamples));
      totalSampleCount += tailSamples;

      const combined = new Float32Array(Math.max(1, totalSampleCount));
      let writeOffset = 0;
      for (const seg of segments) {
        combined.set(seg, writeOffset);
        writeOffset += seg.length;
      }

      // Match active-frame RMS loudness (-18.5 dBFS, soft-limited peak <= 0.86)
      // so female (vais1000) and male (diemdam) voices have identical volume.
      const frameLen = Math.max(1, Math.round(sr * 0.02));
      const floorAmp = Math.pow(10, -45 / 20);
      let activeRmsSum = 0;
      let activeFrames = 0;
      for (let off = 0; off + frameLen <= combined.length; off += frameLen) {
        let sq = 0;
        for (let k = 0; k < frameLen; k += 1) {
          const v = combined[off + k];
          sq += v * v;
        }
        const rms = Math.sqrt(sq / frameLen);
        if (rms > floorAmp) {
          activeRmsSum += rms;
          activeFrames += 1;
        }
      }
      if (activeFrames > 0) {
        const meanRms = activeRmsSum / activeFrames;
        const targetRms = Math.pow(10, -18.5 / 20);
        const rmsGain = Math.max(0.45, Math.min(2.6, targetRms / meanRms));
        const maxPeak = 0.86;
        const knee = maxPeak * 0.88;
        const headroom = maxPeak - knee;
        for (let i = 0; i < combined.length; i += 1) {
          let s = combined[i] * rmsGain;
          const abs = Math.abs(s);
          if (abs > knee) {
            const sign = s < 0 ? -1 : 1;
            s = sign * (knee + headroom * Math.tanh((abs - knee) / headroom));
          }
          combined[i] = s;
        }
      }

      const { wavBuffer, durationSeconds } = encodeWavFromFloat32(
        combined,
        sr,
        { preNormalized: true },
      );
      const synthMs = Number(
        ((self.performance ? self.performance.now() : Date.now()) - t0).toFixed(
          2,
        ),
      );
      self.postMessage(
        {
          type: "result",
          id,
          gender,
          readyGenders,
          sampleRate: sr,
          durationSeconds,
          synthMs,
          wavBuffer,
        },
        [wavBuffer],
      );
    } catch (err) {
      if (cancelledIds.has(id)) {
        cancelledIds.delete(id);
        return;
      }
      self.postMessage({
        type: "error",
        id,
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      if (isHighPriority) {
        activeHighPriorityCount = Math.max(0, activeHighPriorityCount - 1);
      }
    }
  }
};
