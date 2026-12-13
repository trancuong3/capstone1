#!/usr/bin/env node
// Rebuild legacy launcher PNGs from the same cutout as the adaptive icon.
// Uses sharp from the project's frontend npm install. No network requests.
const path = require("node:path");
const fs = require("node:fs/promises");
const sharp = require(require.resolve("sharp", {
  paths: [path.resolve(__dirname, "../../frontend"), process.cwd()],
}));
const res = path.resolve(__dirname, "../app/src/main/res");
const source = path.join(res, "drawable-nodpi/reading_owl.webp");
const densities = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };

async function generate() {
  const mascot = await sharp(source).resize(384, 384).png().toBuffer();
  for (const round of [false, true]) {
    const background = Buffer.from(`<svg width="512" height="512" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="sky" x2="0" y2="100%">
        <stop stop-color="#fff4d8"/><stop offset="1" stop-color="#a7e6d7"/>
      </linearGradient></defs>
      <rect x="8" y="8" width="496" height="496" rx="${round ? 248 : 114}" fill="url(#sky)"/>
    </svg>`);
    const icon = await sharp(background)
      .composite([{ input: mascot, left: 64, top: 64 }])
      .png().toBuffer();
    for (const [density, size] of Object.entries(densities)) {
      const output = path.join(res, "mipmap-" + density);
      await fs.mkdir(output, { recursive: true });
      await sharp(icon).resize(size, size).png({ compressionLevel: 9 })
        .toFile(path.join(output, round ? "ic_launcher_round.png" : "ic_launcher.png"));
    }
  }
}
generate().catch((error) => { console.error(error.message); process.exitCode = 1; });
