/**
 * Pack reviewed Noto PNGs into small same-origin WebP sheets. This is an offline authoring
 * step, never part of a child's session or an application build. Optional first
 * argument: a cache directory of lowercase hexadecimal code point PNGs.
 */
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const root = fileURLToPath(new URL("..", import.meta.url));
const catalog = await readFile(
  path.resolve(root, "../backend/app/services/games/illustration_words.tsv"),
  "utf8",
);
const glyphs = catalog
  .split(/\r?\n/)
  .filter((line) => line && !line.startsWith("#"))
  .map((row) => row.split("\t")[2]);
if (
  glyphs.some((s) => !s || Array.from(s).length !== 1) ||
  new Set(glyphs).size !== glyphs.length
) {
  throw new Error(
    "Expected distinct single-code-point symbols in illustration_words.tsv",
  );
}
const size = 96;
const columns = 5;
const capacity = columns ** 2;
const cache = process.argv[2];
const destination = path.join(root, "public/images/play-learn");
const sheets = [];
const version = "v2.047";

async function fetchPng(id) {
  if (cache) return readFile(path.join(cache, id + ".png"));
  const url =
    "https://raw.githubusercontent.com/googlefonts/noto-emoji/" +
    version +
    "/png/128/emoji_u" +
    id.padStart(4, "0") +
    ".png";
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok)
    throw new Error("Noto " + id + " returned " + response.status);
  return Buffer.from(await response.arrayBuffer());
}

for (let i = 0; i < glyphs.length; i += 8) {
  const batch = await Promise.all(
    glyphs.slice(i, i + 8).map(async (symbol, offset) => {
      const index = i + offset;
      const image = sharp(await fetchPng(symbol.codePointAt(0).toString(16)));
      const meta = await image.metadata();
      if (meta.format !== "png" || meta.width !== 128 || meta.height !== 128) {
        throw new Error("Unexpected source image for " + symbol);
      }
      return {
        input: await image
          .resize(size - 4, size - 4)
          .png()
          .toBuffer(),
        left: (index % columns) * size + 2,
        top: Math.floor((index % capacity) / columns) * size + 2,
      };
    }),
  );
  sheets.push(...batch);
}

await mkdir(destination, { recursive: true });
const files = [];
for (let start = 0; start < sheets.length; start += capacity) {
  const packed = await sharp({
    create: {
      width: columns * size,
      height: columns * size,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite(sheets.slice(start, start + capacity))
    .webp({ quality: 85, alphaQuality: 95, effort: 6 })
    .toBuffer();
  // Version each URL. Reordering a row must never display another animal from cache.
  const fingerprint = createHash("sha256")
    .update(packed)
    .digest("hex")
    .slice(0, 12);
  const file = "words-" + fingerprint + ".webp";
  await writeFile(path.join(destination, file), packed);
  files.push(file);
}
await writeFile(
  path.join(root, "lib/entertainment/memory-atlas.json"),
  JSON.stringify({ columns, files, glyphs: glyphs.join("") }, null, 2) + "\n",
);
console.log(glyphs.length + " symbols, " + files.length + " sheets");
