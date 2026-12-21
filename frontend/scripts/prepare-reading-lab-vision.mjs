/**
 * Prepare the optional, local-only camera lab. No npm install or server change.
 * Re-run after editing comfort-vision-worker.mjs. --check does not use the network.
 * --baseline also prepares the unmodified model for offline comparisons only.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  brotliDecompressSync,
  constants,
  gunzipSync,
} from "node:zlib";

const lab = new URL(
  "../../.cache/reading-research/lab-assets/",
  import.meta.url,
);
const root = process.argv.includes("--reader")
  ? new URL("../public/reading-comfort/v1/", import.meta.url)
  : lab;
const worker = new URL(
  "../lib/reading-lab/comfort-vision-worker.mjs",
  import.meta.url,
);
const workerName = "comfort-vision-worker.mjs";
const registry =
  "https://registry.npmjs.org/@mediapipe/tasks-vision/-/tasks-vision-1.4.0.tgz";
const archiveDigest =
  "90c7f13f997d961821da79409f9bfa4c943641e5786d2142da26970a74adfae1";
const model =
  "https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task";
const originalName = "face_landmarker.task";
const originalDigest =
  "64184e229b263107bc2b804c6625db1341ff2bb731874b0bcc2fe6544e0bc9ff";
const modelName = "face_landmarker_reader.task";
const modelNotice = "FACE_LANDMARKER_CHANGES.txt";
const notice = Buffer.from(
  "MediaPipe Face Landmarker float16 v1, Google, Apache License 2.0.\n" +
    "Source: " +
    model +
    "\n" +
    "ViRead removed the optional face_blendshapes.tflite from this bundle.\n" +
    "The face detector, facial landmarks and geometry metadata are unchanged.\n" +
    "See the accompanying LICENSE and NOTICE.\n",
);
const digests = new Map([
  [
    modelName,
    "4edf2c158cd43791dbe44e172fc19888b83f280c11f6d84489d92a24e66c6a82",
  ],
  [
    "vision_bundle.mjs",
    "17897aaa970254b67480e15e574a07eefff881b837e64e686e0b09ccd1db80e6",
  ],
  [
    "wasm/vision_wasm_module_internal.js",
    "046d9379701c7dfe637daa64abfa9a7202b5600ce1ea59a8fed86a57bb7a35e7",
  ],
  [
    "wasm/vision_wasm_module_internal.wasm",
    "14066d89e6339d0a5957754adb33f95e2e8b68a1276183d77dc7125e360cf48f",
  ],
  [
    "LICENSE",
    "8707eef0533987efc5b155d64761eeb6e20793f50b9bd1a68dad1cf4719d0ed8",
  ],
  [
    "NOTICE",
    "cf26ceb88981e82bc120ab362d25dffae7b68662b506ca8629c4635c607bade3",
  ],
]);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
digests.set(modelNotice, hash(notice));

async function originalModel() {
  for (const dir of new Set([root.href, lab.href])) {
    const local = await readFile(new URL(originalName, dir)).catch((error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (local && hash(local) === originalDigest) return local;
  }
  return download(model, originalDigest);
}

// Face Landmarker can omit the optional expression model when blendshapes
// are disabled. Only this exact SHA-pinned, four-entry v1 ZIP has this layout.
// Preserve the first three local records (including alignment), their central
// directory entries and all original model bytes. Verify the result again
// before writing. This is intentionally not a general archive extractor.
async function readerModel() {
  const original = await originalModel();
  const blendshapesOffset = 2_802_907;
  const directoryOffset = 3_758_272;
  const keptDirectorySize = 233;
  const footer = Buffer.from(original.subarray(-22));
  footer.writeUInt16LE(3, 8);
  footer.writeUInt16LE(3, 10);
  footer.writeUInt32LE(keptDirectorySize, 12);
  footer.writeUInt32LE(blendshapesOffset, 16);
  return Buffer.concat([
    original.subarray(0, blendshapesOffset),
    original.subarray(directoryOffset, directoryOffset + keptDirectorySize),
    footer,
  ]);
}

// Compression is a build step, never part of a child's first request. Keep
// the original files available to clients that do not advertise Brotli.
async function prepareBrotli(name) {
  const target = new URL(name + ".br", root);
  const expected = digests.get(name);
  const intact = (bytes) =>
    hash(brotliDecompressSync(bytes, { maxOutputLength: 16 * 1024 * 1024 })) ===
    expected;
  try {
    if (intact(await readFile(target))) return;
  } catch (error) {
    if (error.code !== "ENOENT" && error.syscall === "open") throw error;
    // Missing, truncated and stale sidecars are regenerated from pinned bytes.
  }
  if (process.argv.includes("--check"))
    throw new Error("Cần chuẩn bị lại " + name + ".br");
  const raw = await readFile(new URL(name, root));
  if (hash(raw) !== expected) throw new Error("Sai mã SHA-256 của " + name);
  const encoded = brotliCompressSync(raw, {
    params: { [constants.BROTLI_PARAM_QUALITY]: 10 },
  });
  if (!intact(encoded) || encoded.length >= raw.length)
    throw new Error("Không thể nén " + name);
  const temp = new URL(name + "." + randomUUID() + ".tmp", root);
  try {
    await writeFile(temp, encoded, { flag: "wx" });
    await rename(temp, target);
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== "ENOENT") throw error;
    });
  }
}

async function download(url, digest) {
  const response = await fetch(url, {
    redirect: "error",
    signal: AbortSignal.timeout(120_000),
  });
  if (!response.ok)
    throw new Error("Tải tài nguyên thất bại, HTTP " + response.status);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (hash(bytes) !== digest) throw new Error("Sai mã SHA-256 của " + url);
  return bytes;
}

// Read just the five pinned regular files from this checksum-verified tarball.
// Never expand archive paths or execute a vendor installation script.
function unpack(archive) {
  const tar = gunzipSync(archive, { maxOutputLength: 64 * 1024 * 1024 });
  const files = new Map();
  for (let i = 0; i + 512 <= tar.length && tar[i] !== 0;) {
    const header = tar.subarray(i, i + 512);
    const entry = header.toString("utf8", 0, 100).split("\0")[0];
    const size = Number.parseInt(header.toString("ascii", 124, 136), 8);
    if (!Number.isSafeInteger(size) || size < 0 || i + 512 + size > tar.length)
      throw new Error("Tệp gói MediaPipe không hợp lệ.");
    if (entry.startsWith("package/") && [0, 48].includes(header[156])) {
      const name = entry.slice(8);
      if (digests.has(name) && name !== modelName && name !== modelNotice)
        files.set(name, tar.subarray(i + 512, i + 512 + size));
    }
    i += 512 + Math.ceil(size / 512) * 512;
  }
  return files;
}

async function isPrepared(name, expected, directory = root) {
  try {
    return hash(await readFile(new URL(name, directory))) === expected;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

if (
  process.argv.includes("--baseline") &&
  !(await isPrepared(originalName, originalDigest, lab))
) {
  if (process.argv.includes("--check"))
    throw new Error("Cần chuẩn bị lại mô hình đối chiếu.");
  await mkdir(lab, { recursive: true });
  await writeFile(new URL(originalName, lab), await originalModel());
}

const source = await readFile(worker);
const missing = [];
for (const [name, expected] of digests) {
  if (!(await isPrepared(name, expected))) missing.push(name);
}
// Reuse only explicitly allowlisted, byte-verified assets from the local lab.
if (process.argv.includes("--reader") && !process.argv.includes("--check")) {
  for (const name of [...missing]) {
    const file = new URL(name, lab);
    const data = await readFile(file).catch(() => null);
    if (!data || hash(data) !== digests.get(name)) continue;
    await mkdir(new URL("wasm/", root), { recursive: true });
    await writeFile(new URL(name, root), data);
    missing.splice(missing.indexOf(name), 1);
  }
}
const staleWorker = !(await isPrepared(workerName, hash(source)));
if (process.argv.includes("--check")) {
  if (staleWorker) missing.push(workerName);
  if (missing.length) throw new Error("Cần chuẩn bị lại " + missing.join(", "));
} else {
  const files = missing.some(
    (name) => name !== modelName && name !== modelNotice,
  )
    ? unpack(await download(registry, archiveDigest))
    : new Map();
  if (missing.includes(modelName)) files.set(modelName, await readerModel());
  if (missing.includes(modelNotice)) files.set(modelNotice, notice);
  for (const name of missing) {
    if (!files.has(name) || hash(files.get(name)) !== digests.get(name))
      throw new Error("Tài nguyên không đúng phiên bản " + name);
  }
  await mkdir(new URL("wasm/", root), { recursive: true });
  for (const name of missing)
    await writeFile(new URL(name, root), files.get(name));
  if (staleWorker) await writeFile(new URL(workerName, root), source);
}

if (process.argv.includes("--also-lab") && process.argv.includes("--reader")) {
  for (const [name, expected] of [...digests, [workerName, hash(source)]]) {
    if (await isPrepared(name, expected, lab)) continue;
    if (process.argv.includes("--check"))
      throw new Error("Cần chuẩn bị lại tài nguyên Góc thử nghiệm " + name);
    const data = await readFile(new URL(name, root));
    if (hash(data) !== expected) throw new Error("Sai mã SHA-256 của " + name);
    await mkdir(new URL("wasm/", lab), { recursive: true });
    await writeFile(new URL(name, lab), data);
  }
}

if (process.argv.includes("--reader")) {
  await prepareBrotli(modelName);
  await prepareBrotli("wasm/vision_wasm_module_internal.wasm");
}

console.log(
  "Đã kiểm tra MediaPipe 1.4.0 và Face Landmarker v1 tại " +
    fileURLToPath(root),
);
