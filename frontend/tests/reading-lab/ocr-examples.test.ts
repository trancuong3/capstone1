// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GET } from "@/app/reading-lab-assets/[...asset]/route";
import {
  fixtureCondition,
  markOcrDifferences,
  OCR_CONDITIONS,
  type OcrExample,
} from "@/lib/reading-lab/ocr-examples";

const report = JSON.parse(
  readFileSync(
    resolve(
      process.cwd(),
      "../docs/research/viread-reading-lab/ocr-example-results.json",
    ),
    "utf8",
  ),
) as { rows: OcrExample[] };

async function read(asset: string, host = "127.0.0.1:3000") {
  return GET(
    new Request("http://127.0.0.1/reading-lab-assets/ocr/" + asset, {
      headers: { host },
    }),
    {
      params: Promise.resolve({ asset: ["ocr", asset] }),
    },
  );
}

afterEach(() => vi.unstubAllEnvs());

describe("Synthetic OCR examples", () => {
  it("serves only known synthetic files and verifies every PNG hash", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const res = await read("examples.json");
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(await res.json()).toEqual(report);
    const { rows } = report;
    expect(rows).toHaveLength(63);
    expect(new Set(rows.map((r) => r.id)).size).toBe(63);
    expect(new Set(rows.map((r) => r.expected)).size).toBe(18);
    expect(new Set(rows.map((r) => r.condition))).toEqual(
      new Set(Object.keys(OCR_CONDITIONS)),
    );
    for (const row of rows) {
      expect(fixtureCondition(row.id)).toBe(row.condition);
      const image = await read(row.id + ".png");
      expect(image.status, row.id).toBe(200);
      expect(image.headers.get("content-type")).toBe("image/png");
      expect(image.headers.get("cache-control")).toContain("no-store");
      const head = new Uint8Array(await image.arrayBuffer(), 0, 8);
      expect([...head]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    }
    for (const value of [
      "vi_noise_02.json",
      "vi_unknown_01.png",
      "vi_noise_04.png",
      "vi_noise_02.png.png",
      "../vi_noise_02.png",
      "vi_clean_02.jpg",
      "private.png",
      "vi_constructor_01.png",
      "vi___proto___01.png",
    ])
      expect((await read(value)).status, value).toBe(404);
    expect((await read("examples.json", "other.test")).status).toBe(404);
    vi.stubEnv("NODE_ENV", "production");
    for (const name of ["examples.json", "vi_italic_03.png"])
      expect((await read(name)).status).toBe(404);
  });

  it("explains the full benchmark, including regressions, without dropping marks", () => {
    const rows = report.rows;
    for (const row of rows) {
      for (const sample of [row.before, row.after]) {
        const edits = markOcrDifferences(row.expected, sample.text);
        expect(edits.filter((e) => e.from !== e.to)).toHaveLength(
          sample.errors,
        );
        expect(edits.map((x) => x.from).join("")).toHaveLength(row.characters);
        expect(edits.map((x) => x.to).join("")).toBe(
          sample.text.normalize("NFC").trim().replace(/\s+/gu, " "),
        );
      }
    }
    expect(
      [-1, 0, 1].map(
        (delta) =>
          rows.filter(
            (r) => Math.sign(r.after.errors - r.before.errors) === delta,
          ).length,
      ),
    ).toEqual([16, 45, 2]);
    expect(
      ["before", "after"].map((key) =>
        rows.reduce((n, r) => n + r[key as "before" | "after"].errors, 0),
      ),
    ).toEqual([96, 75]);
    expect(rows.find((r) => r.id === "vi_italic_03")?.after.text).toContain(
      "góc cây",
    );
    expect(rows.find((r) => r.id === "vi_noise_02")?.after.text).toContain(
      "An ngồi vào bàn ăn",
    );
    expect(rows.find((r) => r.id === "vi_small_text_01")?.after.text).toContain(
      "trên cảnh",
    );
  });

  it("distinguishes NFC, a missing character, an insertion and a substitution", () => {
    expect(
      markOcrDifferences("tối", "tối".normalize("NFD")).every(
        (e) => e.to === e.from,
      ),
    ).toBe(true);
    expect(markOcrDifferences("a", "")).toEqual([{ from: "a", to: "" }]);
    expect(markOcrDifferences("", "ạ")).toEqual([{ from: "", to: "ạ" }]);
    expect(markOcrDifferences("gốc", "góc")[1]).toEqual({ from: "ố", to: "ó" });
    expect(() => markOcrDifferences("", "a".repeat(513))).toThrow();
  });
});
