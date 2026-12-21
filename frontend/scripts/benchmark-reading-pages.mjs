// Verify the public page selection before opening any file in a browser.
// The module graph is served from memory, without app, device, or API access.
import { chromium } from "@playwright/test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const folder = join(root, ".cache", "reading-research", "mdp27");
const source = join(folder, "MDPBench_img_public");
const files = (await readdir(source))
  .filter((name) => /^vi_(?:book|textbook)_[\w.-]+\.jpe?g$/i.test(name))
  .sort();
const sha = (data) => createHash("sha256").update(data).digest("hex");
const fingerprints = [];
for (const file of files)
  fingerprints.push(file + " " + sha(await readFile(join(source, file))));
const input = sha(fingerprints.join("\n"));
assert.equal(files.length, 60);
assert.equal(
  input,
  "27e0eec4e2b274c543f720fadb9d44c153320738483f945773b4880226f26faa",
);
const compare = process.argv.includes("--compare");
const edge = Number(
  process.argv.slice(2).find((arg) => arg !== "--compare") || 2048,
);
assert([1280, 1600, 2048, 2400].includes(edge));
const revision = "92abc50fe359f1232eff725b9b7822d62dc551d7";
const baseline = execFileSync(
  "git",
  ["show", revision + ":frontend/lib/reading/scan-image-preprocess.ts"],
  { cwd: root, encoding: "utf8" },
);
assert.equal(
  sha(baseline),
  "b94619dbe2bc9189653023650a8736787e772d44d774a97438e7d521c2b875ae",
);
const sources = new Map([["/before", baseline]]);
for (const name of [
  "scan-image-preprocess",
  "scan-image-upload",
  "scan-image.worker.ts",
]) {
  const file = name.endsWith(".ts") ? name : name + ".ts";
  const src = await readFile(
    join(root, "frontend", "lib", "reading", file),
    "utf8",
  );
  sources.set("/" + name, src.replaceAll("\r\n", "\n"));
}
const modules = new Map(
  Array.from(sources, ([name, src]) => [name, stripTypeScriptTypes(src)]),
);
const renderer = Object.fromEntries(
  Array.from(sources, ([name, src]) => [name, sha(src)]),
);
const destination = join(folder, "edge-" + edge);
if (!compare) await mkdir(destination, { recursive: true });
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    permissions: [],
    serviceWorkers: "block",
  });
  const origin = "http://127.0.0.1:18982";
  let rejected = 0,
    workerLoads = 0;
  await page.context().route("**/*", (route) => {
    const u = new URL(route.request().url());
    if (u.origin === origin && route.request().method() === "GET") {
      if (u.pathname === "/")
        return route.fulfill({
          contentType: "text/html",
          body: '<input type="file" aria-label="book">',
        });
      if (modules.has(u.pathname)) {
        if (u.pathname === "/scan-image.worker.ts") workerLoads++;
        return route.fulfill({
          contentType: "text/javascript",
          body: modules.get(u.pathname),
        });
      }
    }
    rejected++;
    return route.abort();
  });
  await page.goto(origin);
  await page.evaluate(async () => {
    const old = await import("/before");
    const current = await import("/scan-image-upload");
    window.prepare = [old.preprocessScanImage, current.prepareScanForUpload];
    // Count results, not just worker creations. A fallback does not prove that
    // the browser prepared the picture off the UI thread.
    window.delivered = 0;
    const NativeWorker = window.Worker;
    window.Worker = class extends NativeWorker {
      constructor(url, opts) {
        super(url, opts);
        this.addEventListener("message", (e) => {
          if (e.data?.file instanceof File) window.delivered++;
        });
      }
    };
  });
  const records = [];
  for (const name of files) {
    await page.setInputFiles("input", join(source, name));
    const pair = await page.evaluate(
      async ({ edge, first, compare }) => {
        const file = document.querySelector("input").files[0];
        const next = () =>
          new Promise((resolve) => requestAnimationFrame(resolve));
        const rows = [];
        for (const which of compare ? [first, 1 - first] : [1]) {
          if (compare) {
            await next();
            await next();
          }
          let pending = true,
            gap = 0,
            at = performance.now(),
            blocks = 0;
          const frames = async () => {
            while (pending && compare) {
              await next();
              const current = performance.now();
              gap = Math.max(gap, current - at);
              blocks += Number(current - at > 50);
              at = current;
            }
          };
          const watch = frames();
          const before = window.delivered;
          const start = performance.now();
          const p = await window.prepare[which](file, { maxLongEdge: edge });
          const ms = performance.now() - start;
          pending = false;
          await watch;
          const data = new Uint8Array(await p.file.arrayBuffer());
          let binary = "";
          for (let i = 0; i < data.length; i += 8192)
            binary += String.fromCharCode(...data.subarray(i, i + 8192));
          rows[which] = {
            input: file.size,
            bytes: data.length,
            orientation: p.exifOrientation,
            width: p.width,
            height: p.height,
            ms: Math.round(ms * 10) / 10,
            gap: Math.round(gap * 10) / 10,
            blocks,
            worker: window.delivered - before,
            b64: btoa(binary),
          };
        }
        return rows;
      },
      { edge, first: records.length % 2, compare },
    );
    const phone = name.split("_").length > 3;
    const { b64, ...row } = pair[1];
    assert(Math.max(row.height, row.width) <= edge);
    const body = Buffer.from(b64, "base64");
    if (compare) {
      assert.equal(sha(body), sha(Buffer.from(pair[0].b64, "base64")));
      assert.deepEqual(
        [row.width, row.height, row.orientation],
        [pair[0].width, pair[0].height, pair[0].orientation],
      );
      records.push({
        phone,
        pair: pair.map(({ ms, gap, blocks, worker }) => ({
          ms,
          gap,
          blocks,
          worker,
        })),
      });
    } else {
      await writeFile(join(destination, name), body);
      records.push({ ...row, name, sha256: sha(body) });
    }
  }
  assert.equal(rejected, 0);
  const metadata = {
    edge,
    browser: browser.version(),
    preprocessor: renderer["/scan-image-preprocess"],
    input,
    renderer,
    workerLoads,
  };
  if (!compare) {
    await writeFile(
      join(destination, "report.json"),
      JSON.stringify({ ...metadata, records }, null, 2) + "\n",
    );
    console.log(
      JSON.stringify({
        count: records.length,
        edge,
        rejected,
        workerLoads,
        bytes: records.reduce((n, x) => n + x.bytes, 0),
      }),
    );
  } else {
    const summarize = (phone) =>
      [0, 1].map((which) => {
        const group = records
          .filter((item) => item.phone === phone)
          .map((item) => item.pair[which]);
        const metrics = {
          views: group.length,
          worker_results: group.reduce((n, x) => n + x.worker, 0),
          gaps_over_50_ms: group.reduce((n, x) => n + x.blocks, 0),
        };
        for (const key of ["ms", "gap"]) {
          const samples = group.map((r) => r[key]).sort((a, b) => a - b);
          metrics[key] = {
            p50: samples[Math.floor(samples.length / 2)],
            p95: samples[Math.ceil(0.95 * samples.length) - 1],
          };
        }
        return metrics;
      });
    const report = {
      ...metadata,
      revision,
      identical: records.length,
      rejected,
      photos: summarize(true),
      digital: summarize(false),
    };
    assert.equal(report.photos[1].worker_results, 45);
    await writeFile(
      join(folder, "paired-render-" + edge + ".json"),
      JSON.stringify(report, null, 2) + "\n",
    );
    console.log(JSON.stringify(report));
  }
} finally {
  await browser.close();
}
