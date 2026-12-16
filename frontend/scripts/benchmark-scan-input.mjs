// Local Chromium. Real JPEG decoding, only synthetic asymmetric test patterns.
// Compare to the pinned input path. No page or user data, camera, upload or API.
import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import ts from "typescript";

const baseline = "49dccf4c2d4180e4e6610c7fe978979558b0f849";
const file = "frontend/lib/reading/scan-image-preprocess.ts";
const root = fileURLToPath(new URL("../../", import.meta.url));
const original = execFileSync("git", ["show", baseline + ":" + file], {
  cwd: root,
});
assert.equal(
  createHash("sha256").update(original).digest("hex"),
  "2ffca4c424d8b997efd10c5d57958b6f7984be75e0f71275ca24d6bcf82aef89",
);
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const requests = [];
  page.on("request", (req) => {
    if (req.url().startsWith("http")) requests.push(new URL(req.url()).origin);
  });
  await page.route("**/*", (route) => route.abort());
  for (const [which, source] of [
    ["before", original],
    ["after", readFileSync(root + file)],
  ]) {
    const { outputText } = ts.transpileModule(source.toString("utf8"), {
      compilerOptions: {
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.CommonJS,
      },
    });
    await page.addScriptTag({
      content:
        "(()=>{const exports={};" +
        outputText +
        "\nwindow." +
        which +
        "=exports.preprocessScanImage;})();",
    });
  }
  if (process.argv[2] === "--pages") {
    // Only used by the synthetic Vietnamese text benchmark. No real page data.
    const records = JSON.parse(readFileSync(0, "utf8"));
    assert(Array.isArray(records) && records.length <= 100);
    for (const image of records) {
      assert(typeof image === "string" && image.length <= 3_000_000);
      const output = await page.evaluate(async (data) => {
        const bytes = Uint8Array.from(atob(data), (x) => x.charCodeAt(0));
        const input = new File([bytes], "synthetic.jpg", {
          type: "image/jpeg",
        });
        const response = {};
        for (const which of ["before", "after"]) {
          const prepared = await window[which](input);
          const jpg = new Uint8Array(await prepared.file.arrayBuffer());
          let binary = "";
          for (let i = 0; i < jpg.length; i += 8192)
            binary += String.fromCharCode(...jpg.subarray(i, i + 8192));
          response[which] = btoa(binary);
        }
        return response;
      }, image);
      process.stdout.write(JSON.stringify(output) + "\n");
    }
    assert.deepEqual(requests, []);
  } else {
    const result = await page.evaluate(async () => {
      const colors = [
        [220, 20, 25],
        [16, 177, 40],
        [32, 50, 220],
        [235, 196, 25],
      ];
      const makeJpeg = async (w, h) => {
        const canvas = document.createElement("canvas");
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext("2d");
        for (let i = 0; i < 4; i++) {
          ctx.fillStyle = "rgb(" + colors[i].join(",") + ")";
          ctx.fillRect(
            ((i % 2) * w) / 2,
            (Math.floor(i / 2) * h) / 2,
            w / 2,
            h / 2,
          );
        }
        ctx.fillStyle = "#ffffff";
        ctx.font = "bold " + Math.max(12, w / 45) + "px sans-serif";
        for (let j = 1; j <= 13; j++)
          ctx.fillText(
            "Bé giữ dấu hỏi, ngã, nặng.  Đọc chậm thôi!",
            w * 0.15,
            h * (0.13 + j * 0.05),
          );
        const blob = await new Promise((resolve) =>
          canvas.toBlob(resolve, "image/jpeg", 0.93),
        );
        canvas.width = 0;
        return blob;
      };
      function photo(jpeg, orientation) {
        const exif = Uint8Array.from([
          255,
          225,
          0,
          34,
          69,
          120,
          105,
          102,
          0,
          0,
          73,
          73,
          42,
          0,
          8,
          0,
          0,
          0,
          1,
          0,
          18,
          1,
          3,
          0,
          1,
          0,
          0,
          0,
          orientation,
          0,
          0,
          0,
          0,
          0,
          0,
          0,
        ]);
        return new File([jpeg.slice(0, 2), exif, jpeg.slice(2)], "test.jpg", {
          type: "image/jpeg",
        });
      }
      async function inspect(result) {
        const image = await createImageBitmap(result.file);
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(image, 0, 0);
        const order = [];
        for (let i = 0; i < 4; i++) {
          const pixel = ctx.getImageData(
            image.width * (i % 2 ? 0.94 : 0.06),
            image.height * (i < 2 ? 0.06 : 0.94),
            1,
            1,
          ).data;
          order.push(
            colors.findIndex((rgb) =>
              rgb.every((v, k) => Math.abs(v - pixel[k]) < 35),
            ),
          );
        }
        const head = await result.file.slice(0, 1000).text();
        const data = {
          order: order.join(""),
          width: image.width,
          height: image.height,
          hasExif: head.includes("Exif\x00\x00"),
        };
        canvas.width = 0;
        image.close();
        return data;
      }
      const expected = [
        "0123",
        "1032",
        "3210",
        "2301",
        "0213",
        "2031",
        "3120",
        "1302",
      ];
      const small = await makeJpeg(480, 320);
      const cases = [];
      for (const shape of ["landscape", "square", "scaled"]) {
        const image = shape === "square" ? await makeJpeg(440, 440) : small;
        for (let orientation = 1; orientation <= 8; orientation++) {
          const input = photo(image, orientation);
          const edge = shape === "scaled" ? 240 : 2048;
          const row = { shape, orientation };
          for (const which of ["before", "after"]) {
            const output = await window[which](input, { maxLongEdge: edge });
            const value = await inspect(output);
            const w = shape === "scaled" ? 240 : shape === "square" ? 440 : 480;
            const h = shape === "scaled" ? 160 : shape === "square" ? 440 : 320;
            row[which] = {
              ...value,
              correct:
                value.order === expected[orientation - 1] &&
                value.width === (orientation >= 5 ? h : w) &&
                value.height === (orientation >= 5 ? w : h) &&
                value.width === output.width &&
                value.height === output.height,
            };
          }
          cases.push(row);
        }
      }
      const plain = new File([await makeJpeg(1840, 1380)], "upright.jpg", {
        type: "image/jpeg",
      });
      const measurements = { before: [], after: [] },
        calls = { before: 0, after: 0 };
      const original = window.createImageBitmap.bind(window);
      let label;
      window.createImageBitmap = (...args) => {
        if (label) calls[label]++;
        return original(...args);
      };
      for (let r = -2; r < 24; r++) {
        for (const which of r % 2 ? ["before", "after"] : ["after", "before"]) {
          label = r < 0 ? null : which;
          const t = performance.now();
          const prepared = await window[which](plain);
          const elapsed = performance.now() - t;
          if (
            prepared.file !== plain ||
            prepared.width !== 1840 ||
            prepared.height !== 1380
          )
            throw Error("Changed compact image");
          if (r >= 0) measurements[which].push(elapsed);
        }
      }
      const timing = {};
      for (const [name, values] of Object.entries(measurements)) {
        values.sort((a, b) => a - b);
        timing[name] = {
          decode_calls: calls[name],
          median_ms: Number(((values[11] + values[12]) / 2).toFixed(3)),
          p95_ms: Number(values[22].toFixed(3)),
        };
      }
      return {
        cases,
        compact_jpeg: {
          width: 1840,
          height: 1380,
          bytes: plain.size,
          pairs: 24,
          timing,
        },
      };
    });
    assert.deepEqual(requests, []);
    const summary = {
      baseline,
      chromium: browser.version(),
      scope:
        "Generated asymmetric JPEG patterns. Eight EXIF orientations on a rectangle, a square and a downscaled rectangle. Compact JPEG timings cover only local preparation, alternating order after two warmups.",
      count: result.cases.length,
      before_correct: result.cases.filter((x) => x.before.correct).length,
      after_correct: result.cases.filter((x) => x.after.correct).length,
      ...result,
    };
    console.log(
      summary.before_correct,
      summary.after_correct,
      "of",
      summary.count,
      summary.compact_jpeg,
    );
    assert.equal(summary.after_correct, 24);
    assert(summary.cases.every((r) => !r.after.hasExif));
    assert.equal(result.compact_jpeg.timing.after.decode_calls, 0);
    if (process.argv[2])
      writeFileSync(
        process.argv[2],
        JSON.stringify(summary, null, 2) + "\n",
        "utf8",
      );
  }
} finally {
  await browser.close();
}
