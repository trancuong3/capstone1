/**
 * Offline RNNoise WASM benchmark. Run with --prepare once, then use stdin:
 * repeated uint32 LE byte count + mono float32 LE normalized PCM at 48 kHz.
 * One response with the same framing and sample count per complete request.
 * Only --prepare can download anything. Diagnostics always go to stderr.
 */
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { endianness } from "node:os";
import { gunzipSync } from "node:zlib";
import { denoiseClip, FRAME, RATE } from "./rnnoise-web-core.mjs";

const cache = new URL(
  "../../.cache/reading-research/noise/rnnoise-web/",
  import.meta.url,
);
const release =
  "https://registry.npmjs.org/@shiguredo/rnnoise-wasm/-/rnnoise-wasm-2025.1.5.tgz";
const xiph = "70f1d256acd4b34a572f999a05c87bf00b67730d";
const digests = {
  "rnnoise.mjs":
    "e6958293a0118bf9860cb2753332f7562531cc987c914552c426cd7d7180a63e",
  LICENSE: "a6cba85bc92e0cff7a450b1d873c0eaa2e9fc96bf472df0247a26bec77bf3ff9",
  COPYING: "45d37ca1cdb278c088e1aa85e0e65ca3a534ed86a28dcc96ca16810248a61d35",
};

function verify(bytes, expected) {
  if (createHash("sha256").update(bytes).digest("hex") !== expected) {
    throw new Error("RNNoise resource checksum mismatch");
  }
  return bytes;
}

async function readVerified() {
  for (const [name, digest] of Object.entries(digests)) {
    verify(await readFile(new URL(name, cache)), digest);
  }
}

async function download(url, expectedSize, digest) {
  const response = await fetch(url, { redirect: "error", credentials: "omit" });
  if (!response.ok)
    throw new Error(`Resource request failed: ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length !== expectedSize)
    throw new Error("Unexpected resource size");
  return verify(bytes, digest);
}

async function prepare() {
  try {
    await readVerified();
    return;
  } catch {
    // Download only on an explicit --prepare invocation.
  }
  const archive = await download(
    release,
    3_182_251,
    "8e0690aee3f83fd80f45fbe69a5a243808f7a5bd42e0e28501f34dbe14700bb1",
  );
  const files = new Map();
  const tar = gunzipSync(archive, { maxOutputLength: 6_000_000 });
  // Pick just the two known files from the pinned tarball. No extraction
  // paths or package scripts from the downloaded archive are ever executed.
  for (let pos = 0; pos + 512 <= tar.length && tar[pos] !== 0;) {
    const name = tar.toString("utf8", pos, pos + 100).split("\0")[0];
    const size = Number.parseInt(
      tar.toString("ascii", pos + 124, pos + 136),
      8,
    );
    if (
      !Number.isSafeInteger(size) ||
      size < 0 ||
      pos + 512 + size > tar.length
    ) {
      throw new Error("Invalid npm tarball entry");
    }
    const content = tar.subarray(pos + 512, pos + 512 + size);
    if (name === "package/dist/rnnoise.js") files.set("rnnoise.mjs", content);
    if (name === "package/LICENSE") files.set("LICENSE", content);
    pos += 512 + Math.ceil(size / 512) * 512;
  }
  files.set(
    "COPYING",
    await download(
      `https://raw.githubusercontent.com/xiph/rnnoise/${xiph}/COPYING`,
      1_612,
      digests.COPYING,
    ),
  );
  await mkdir(cache, { recursive: true });
  for (const [name, digest] of Object.entries(digests)) {
    await writeFile(new URL(name, cache), verify(files.get(name), digest));
  }
}

async function nodeEngine() {
  // This Emscripten build checks for window/WorkerGlobalScope even though all
  // model and WASM bytes are inline. Don't install a permanent browser shim.
  const { Rnnoise } = await import(new URL("rnnoise.mjs", cache));
  const prior = Object.getOwnPropertyDescriptor(globalThis, "window");
  let engine;
  try {
    if (!prior)
      Object.defineProperty(globalThis, "window", {
        value: {},
        configurable: true,
      });
    engine = await Rnnoise.load();
  } finally {
    if (!prior) delete globalThis.window;
  }
  if (engine.frameSize !== FRAME)
    throw new Error("RNNoise frame size mismatch");
  return {
    async run(source, stats) {
      const frameTimes = stats ? [] : undefined;
      const cpu = process.cpuUsage();
      const start = performance.now();
      const audio = denoiseClip(engine, source, frameTimes);
      const ms = performance.now() - start;
      const elapsed = process.cpuUsage(cpu);
      return {
        audio,
        ms,
        cpuMs: (elapsed.user + elapsed.system) / 1000,
        frameTimes,
      };
    },
    close() {},
  };
}

async function serve(engine, stats) {
  const header = Buffer.alloc(4);
  let headerDone = 0;
  let body;
  let filled = 0;
  for await (const chunk of process.stdin) {
    let pos = 0;
    while (pos < chunk.length) {
      if (!body) {
        const size = Math.min(4 - headerDone, chunk.length - pos);
        chunk.copy(header, headerDone, pos, pos + size);
        pos += size;
        headerDone += size;
        if (headerDone !== 4) continue;
        const bytes = header.readUInt32LE(0);
        if (bytes % 4 || bytes > 120 * RATE * 4)
          throw new RangeError("Invalid audio length");
        body = Buffer.alloc(bytes);
        filled = 0;
      }
      const count = Math.min(body.length - filled, chunk.length - pos);
      chunk.copy(body, filled, pos, pos + count);
      pos += count;
      filled += count;
      if (filled !== body.length) continue;
      const source = new Float32Array(
        body.buffer,
        body.byteOffset,
        body.length / 4,
      );
      const { audio, ms, cpuMs, frameTimes } = await engine.run(source, stats);
      if (audio.byteLength !== body.length)
        throw new Error("Output length changed");
      if (stats) {
        frameTimes.sort((a, b) => a - b);
        console.error(
          JSON.stringify({
            samples: audio.length,
            ms,
            cpuMs,
            frames: frameTimes.length,
            frameP95: frameTimes[Math.ceil(frameTimes.length * 0.95) - 1],
            frameMax: frameTimes.at(-1),
            over10ms: frameTimes.filter((t) => t > 10).length,
          }),
        );
      }
      const response = Buffer.concat([
        header,
        Buffer.from(audio.buffer, audio.byteOffset, audio.byteLength),
      ]);
      if (!process.stdout.write(response)) await once(process.stdout, "drain");
      headerDone = 0;
      body = undefined;
    }
  }
  if (headerDone || body) throw new Error("Incomplete sample frame");
}

async function main() {
  const args = new Set(process.argv.slice(2));
  for (const flag of args) {
    if (!["--prepare", "--check", "--stats", "--chromium"].includes(flag)) {
      throw new Error(`Unknown option ${flag}`);
    }
  }
  if (args.has("--prepare") && args.has("--check"))
    throw new Error("Choose one resource mode");
  if (args.has("--prepare")) await prepare();
  await readVerified();
  if (args.has("--prepare") || args.has("--check")) {
    console.error(
      "Verified @shiguredo/rnnoise-wasm 2025.1.5 and both licenses",
    );
    return;
  }
  if (endianness() !== "LE") throw new Error("Little-endian host required");
  const started = performance.now();
  const engine = args.has("--chromium")
    ? await (await import("./rnnoise-web-chromium.mjs")).chromiumEngine(cache)
    : await nodeEngine();
  try {
    if (args.has("--stats"))
      console.error(JSON.stringify({ startupMs: performance.now() - started }));
    await serve(engine, args.has("--stats"));
  } finally {
    await engine.close();
  }
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
