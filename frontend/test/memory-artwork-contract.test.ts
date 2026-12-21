import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { expect, it } from "vitest";
import atlas from "@/lib/entertainment/memory-atlas.json";

it("keeps the reviewed Vietnamese vocabulary and all locally served artwork in sync", () => {
  const source = readFileSync(
    resolve("../backend/app/services/games/illustration_words.tsv"),
    "utf8",
  );
  const symbols = source
    .split(/\r?\n/u)
    .filter((row) => row && !row.startsWith("#"))
    .map((row) => row.split("\t")[2]);
  expect(Array.from(atlas.glyphs)).toEqual(symbols);
  expect(new Set(symbols).size).toBe(symbols.length);
  expect(atlas.files).toHaveLength(
    Math.ceil(symbols.length / atlas.columns ** 2),
  );
  for (const file of atlas.files) {
    const bytes = readFileSync(resolve("public/images/play-learn", file));
    expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
    const fingerprint = createHash("sha256")
      .update(bytes)
      .digest("hex")
      .slice(0, 12);
    expect(file).toBe("words-" + fingerprint + ".webp");
  }
});
