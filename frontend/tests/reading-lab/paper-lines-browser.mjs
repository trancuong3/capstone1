/**
 * Printed-page experiment. All data is drawn locally in Chromium. Use
 * "validation" for the frozen final set. "development", "stress" and
 * "tiny" were inspected while selecting the display and abstention rules.
 * Only aggregate counts, timings and code hashes leave the process.
 */
import { chromium } from "@playwright/test";
import ts from "typescript";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const group = process.argv[2];
if (!["development", "stress", "tiny", "validation"].includes(group))
  throw Error("Choose development, stress, tiny or validation");
const input = readFileSync(
  new URL("../../lib/reading/paper-lines.ts", import.meta.url),
  "utf8",
);
const sha = (source) =>
  createHash("sha256").update(source.replaceAll("\r\n", "\n")).digest("hex");
const code = ts.transpileModule(input, {
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
  },
}).outputText;
(async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.route("**/*", (route) => route.abort());
    await page.addScriptTag({ content: "const exports={};" + code });
    const result = await page.evaluate(async (group) => {
      const validation = group === "validation";
      const holdout = group === "tiny" || validation;
      const check = group !== "development";
      const { findPaperLines, wrapPaperLine } = exports;
      const phrases = validation
        ? [
            "Trên cánh đồng, diều bay cao vút.",
            "Lớp học sáng bừng khi cô mở cửa.",
            "Ơ kìa, sóc đã tìm thấy hạt dẻ!",
            "Mưa đổ ào ào trên mái tôn.",
            "Nghỉ hè, chị em Phương về quê.",
            "Bố dắt xe qua cây cầu gỗ.",
            "Cả nhà quây quần bên nồi bánh.",
            "Bà ơi, khi nào cây ổi ra quả?",
            "Tiếng gà gáy vang trên nương.",
            "Mình cùng tập bơi ở bể nhé!",
            "Đến trưa thì sương mù tan hết.",
            "Ngày chủ nhật, Dũng dậy thật sớm.",
          ]
        : holdout
          ? [
              "Đêm qua gió thổi suốt dọc bờ sông.",
              "Chiếc lá vương giọt sương trong vắt.",
              "Cánh đồng hôm nay có mùi rơm mới.",
              "Buổi trưa, bố đưa em đến thư viện.",
              "Bên bếp lửa, bà kể chuyện ngày xưa.",
              "Chúng tớ cùng mang nước tưới cây.",
              "Từ trên đèo, Minh trông thấy bản làng.",
              "Chị nhặt những bông hoa vừa rụng.",
              "Muốn sang bờ bên kia, ta đi lối nào?",
              "Mẹ bảo tháng sáu thường có mưa rào.",
              "Một đàn cò trắng sà xuống bờ ao.",
              "Cún chơi đùa với chiếc bóng của mình.",
            ]
          : check
            ? [
                "Vừa đến trường, An đã thấy bạn đứng chờ.",
                "Chó đốm chạy đón bà ở cuối ngõ.",
                "Nắng óng ánh trên đồng lúa chín.",
                "Bé nhặt được một chiếc lá nhỏ xíu.",
                "Lũ chuồn chuồn chao liệng khắp sân.",
                "Hoa bưởi thơm dịu trong buổi sớm.",
                "Trên mái dốc, nước mưa rơi lộp bộp.",
                "Đàn vịt lạch bạch đi qua dòng suối.",
                "Tớ sẽ giữ chỗ này cho cậu nhé!",
                "Chim én ơi, mùa xuân về rồi!",
                "Núi rừng mờ dần sau làn sương trắng.",
                "Đỉnh đồi rực một màu hoa đỏ thắm.",
              ]
            : [
                "Chiều ấy, mưa rơi trên mái lá.",
                "Mẹ kể chuyện chú thỏ nhỏ.",
                "Đường về bản uốn quanh đồi.",
                "Dưới suối, cá quẫy đuôi.",
                "Nắng lên, bé mở cửa sổ.",
                "Có tiếng khèn gọi bạn ơi!",
                "Bé thấy một chiếc lá vàng.",
                "Những hạt đậu đã nảy mầm.",
                "Mẹ ẵm em qua ngõ nhỏ.",
                "Kiến vàng ghé thăm vườn.",
                "Mẹ ơi, chim én về rồi!",
                "Hãy giữ sách sạch nhé.",
              ];
      const designs = validation
        ? [
            "Times New Roman",
            "Verdana",
            "Tahoma",
            "Georgia",
            "Arial",
            "Segoe UI",
            "Calibri",
            "Consolas",
            "Cambria",
            "Trebuchet MS",
          ]
        : holdout
          ? [
              "Garamond",
              "Arial",
              "Tahoma",
              "Cambria",
              "Times New Roman",
              "Segoe UI",
              "Georgia",
              "Calibri",
            ]
          : check
            ? [
                "Arial",
                "Georgia",
                "Tahoma",
                "Verdana",
                "Times New Roman",
                "Consolas",
              ]
            : ["Cambria", "Segoe UI", "Calibri", "Courier New", "Trebuchet MS"];
      let seed = validation ? 70931 : holdout ? 230197 : check ? 62813 : 172021;
      function random() {
        seed = (Math.imul(1664525, seed) + 1013904223) >>> 0;
        return seed / 4294967296;
      }
      async function pageImage(index, kind) {
        const width = validation
            ? Math.round(440 + 360 * random())
            : (holdout
                ? [471, 630, 749, 795]
                : check
                  ? [492, 684, 777, 806]
                  : [535, 793, 820])[index % (check ? 4 : 3)],
          height = Math.round(
            width *
              (validation
                ? 1.06 + 0.22 * random()
                : holdout
                  ? 1.185
                  : check
                    ? 1.26
                    : 1.23),
          );
        const pic = document.createElement("canvas");
        pic.width = width;
        pic.height = height;
        const c = pic.getContext("2d", { willReadFrequently: true });
        const fontSize = validation
          ? Math.round(width * (0.02 + random() * 0.018))
          : Math.round(
              width *
                (holdout
                  ? [0.0215, 0.0305, 0.035, 0.0275]
                  : check
                    ? [0.023, 0.026, 0.031, 0.038]
                    : [0.024, 0.029, 0.033])[
                  Math.floor(index / 3) % (check ? 4 : 3)
                ],
            );
        const angle =
          kind === "strong"
            ? validation
              ? -10
              : 10
            : [
                  "tilt",
                  "shadow",
                  "jpeg",
                  "dense",
                  "margin",
                  "paragraph",
                  "short",
                  "ragged",
                  "cols2",
                  "cols3",
                  "notes",
                  "sparse",
                  "photo",
                  "twoPhotos",
                ].includes(kind)
              ? validation
                ? random() * 10 - 5
                : (holdout
                    ? [-3.8, 1.2, -5.4, 0.4, 5.5]
                    : check
                      ? [4.7, -0.9, -4.2, 2.4, -2.6]
                      : [-5.1, -3.2, 1.7, 3.1, 5.2])[
                    (index * 3 + Math.floor(index / 5)) % 5
                  ]
              : 0;
        const rad = (angle * Math.PI) / 180;
        const font =
          designs[
            validation
              ? Math.floor(random() * designs.length)
              : (holdout ? 3 * index + Math.floor(index / 4) : index) %
                designs.length
          ];
        const lineHeight = validation
          ? Math.round(
              fontSize *
                (kind === "dense"
                  ? 1.1 + 0.21 * random()
                  : 1.5 + 0.42 * random()),
            )
          : Math.round(
              fontSize *
                (kind === "dense" ? [1.14, 1.18, 1.28] : [1.42, 1.62, 1.84])[
                  (index + Math.floor(index / 3)) % 3
                ],
            );
        const count =
          kind === "one"
            ? 1
            : kind === "blank" || kind === "illustration" || kind === "lines"
              ? 0
              : kind === "sparse"
                ? 2
                : validation
                  ? 4 + Math.floor(10 * random())
                  : (holdout
                      ? [7, 10, 13, 16]
                      : check
                        ? [5, 8, 12, 15]
                        : [9, 11, 13, 14])[index % 4];
        const left = kind === "margin" ? width * 0.055 : width * 0.09;
        const first = (height - (count - 1) * lineHeight) / 2 + fontSize * 0.32;
        const gradient = c.createLinearGradient(0, 0, width, height);
        gradient.addColorStop(0, kind === "shadow" ? "#89775d" : "#fffdf8");
        gradient.addColorStop(1, "#fffdfa");
        c.fillStyle = gradient;
        c.fillRect(0, 0, width, height);
        c.translate(width / 2, height / 2);
        c.rotate(rad);
        c.translate(-width / 2, -height / 2);
        c.fillStyle = "#21282a";
        const boxes = [];
        c.font = (index % 4 === 0 ? "bold " : "") + fontSize + "px " + font;
        for (let k = 0; k < count; k++) {
          let phrase = phrases[(k + index) % phrases.length];
          if (kind === "short" && k % 4 === 0)
            phrase = validation
              ? "Ồ, kìa!"
              : holdout
                ? "Này, An!"
                : check
                  ? "Bà ơi!"
                  : "Mẹ ơi!";
          if (kind === "ragged")
            phrase = phrase
              .split(" ")
              .slice(0, 2 + (k % 6))
              .join(" ");
          if (kind === "notes" && k % 3 === 0)
            phrase = validation
              ? "4. Chia 15 viên bi cho 3 bạn."
              : holdout
                ? "3. Đoạn đường dài 800 m."
                : check
                  ? "2. Mỗi hộp có 12 chiếc bút."
                  : "1. Ngày 05 tháng 8 năm 2026.";
          let measure = c.measureText(phrase);
          const span = Math.min(measure.width, width * 0.815);
          const x =
              kind === "paragraph" && k % 4 === 0 ? left + width * 0.085 : left,
            y = first + k * lineHeight;
          const ranges = [];
          const scaleX = span / measure.width;
          for (const m of phrase.matchAll(/\S+/gu)) {
            const word = c.measureText(m[0]);
            const start =
              x + c.measureText(phrase.slice(0, m.index)).width * scaleX;
            ranges.push([
              start - word.actualBoundingBoxLeft * scaleX,
              start + word.actualBoundingBoxRight * scaleX,
            ]);
          }
          boxes.push({
            x,
            y,
            ranges,
            top: y - measure.actualBoundingBoxAscent,
            bottom: y + measure.actualBoundingBoxDescent,
            span,
          });
          if (kind === "columns") {
            c.fillText("Hạt nảy mầm.", x, y, width * 0.32);
            c.fillText("Mùa hè đến.", width * 0.57, y, width * 0.32);
          } else if (kind === "cols2" || kind === "cols3") {
            const right =
              width *
              (holdout ? 0.53 + 0.015 * (k % 4) : 0.535 + 0.02 * (k % 3));
            const ax =
              width * (holdout ? 0.34 + 0.06 * (k % 2) : 0.33 + 0.08 * (k % 2));
            c.fillText(phrase, x, y, ax);
            c.fillText(
              linesafe(phrase),
              right,
              y + (kind === "cols3" ? lineHeight * 0.48 : 0),
              width * 0.365,
            );
            function linesafe(t) {
              return t.split(" ").reverse().join(" ");
            }
          } else c.fillText(phrase, x, y, span);
        }
        if (kind === "illustration") {
          for (let i = 0; i < 8; i++) {
            c.fillStyle = i % 2 ? "#ac3341" : "#277243";
            c.beginPath();
            c.arc(
              width * random(),
              height * random(),
              40 + 100 * random(),
              0,
              2 * Math.PI,
            );
            c.fill();
          }
        }
        if (kind === "lines")
          for (let i = 0; i < 9; i++)
            c.fillRect(left, 100 + i * 65, width * 0.8, 4);
        c.setTransform(1, 0, 0, 1, 0, 0);
        if (kind === "photo" || kind === "twoPhotos") {
          const d = c.getImageData(0, 0, width, height);
          for (let j = 0; j < d.data.length; j += 4) {
            const a = Math.floor((random() + random() + random() - 1.5) * 25);
            const gamma = 0.53 + 0.47 * (j / d.data.length);
            d.data[j] = d.data[j + 1] = d.data[j + 2] = d.data[j] * gamma + a;
          }
          c.putImageData(d, 0, 0);
          if (kind === "twoPhotos") {
            c.fillStyle = "#285baf";
            c.fillRect(
              width * 0.16,
              height * 0.36,
              width * 0.67,
              height * 0.24,
            );
            c.fillStyle = "#be5a49";
            c.beginPath();
            c.arc(width * 0.58, height * 0.44, width * 0.22, 0, 2 * Math.PI);
            c.fill();
            c.fillStyle = "#705824";
            c.fillRect(0, height * 0.94, width, height * 0.06);
          }
        }
        if (kind === "jpeg" || kind === "photo") {
          const jpg = await new Promise((r) =>
            pic.toBlob(r, "image/jpeg", 0.55),
          );
          const bitmap = await createImageBitmap(jpg);
          c.drawImage(bitmap, 0, 0);
          bitmap.close();
        }
        const data = c.getImageData(0, 0, width, height);
        const start = performance.now();
        const layout = findPaperLines(data);
        const ms = performance.now() - start;
        let clipped = 0,
          divided = 0,
          words = 0;
        if (layout && layout.lines.length === count) {
          for (let k = 0; k < count; k++) {
            const row = layout.lines[k];
            const b = boxes[k];
            const boundaries = [8, 13].flatMap((r) =>
              wrapPaperLine(row, r)
                .slice(1)
                .map((p) => p.left),
            );
            let outside = false;
            const a = rad + layout.angle;
            for (const x of [b.x, b.x + b.span])
              for (const y of [b.top, b.bottom]) {
                const ux =
                  (x - width / 2) * Math.cos(a) -
                  (y - height / 2) * Math.sin(a) +
                  layout.width / 2;
                const uy =
                  (y - height / 2) * Math.cos(a) +
                  (x - width / 2) * Math.sin(a) +
                  layout.height / 2;
                if (
                  ux < row.left - 2 ||
                  ux > row.right + 2 ||
                  uy < row.top - 1 ||
                  uy > row.bottom + 1
                )
                  outside = true;
              }
            if (outside) clipped++;
            for (const [left, right] of b.ranges) {
              const edges = [left, right].map(
                (x) =>
                  (x - width / 2) * Math.cos(a) -
                  (b.y - height / 2) * Math.sin(a) +
                  layout.width / 2,
              );
              if (boundaries.some((x) => x > edges[0] + 1 && x < edges[1] - 1))
                divided++;
              words++;
            }
          }
        }
        return {
          kind,
          count,
          rows: layout?.lines.length ?? 0,
          ms,
          clipped,
          words,
          divided,
        };
      }
      const rows = [];
      for (const kind of [
        "flat",
        "dense",
        "paragraph",
        "short",
        "ragged",
        "notes",
        "sparse",
        "photo",
        "cols2",
        "cols3",
        "twoPhotos",
        ...(check ? ["strong", "blank", "lines", "illustration", "one"] : []),
      ]) {
        for (
          let i = 0;
          i < (validation ? 36 : holdout ? 32 : check ? 24 : 20);
          i++
        )
          rows.push(await pageImage(i, kind));
      }
      return rows;
    }, group);
    const report = {
      group,
      chromium: browser.version(),
      environment: process.platform,
      detector_sha256: sha(input),
      benchmark_sha256: sha(readFileSync(new URL(import.meta.url), "utf8")),
      groups: {},
    };
    for (const kind of new Set(result.map((r) => r.kind))) {
      const manual = [
        "cols2",
        "cols3",
        "twoPhotos",
        "strong",
        "blank",
        "lines",
        "illustration",
        "one",
      ].includes(kind);
      const rows = result.filter((r) => r.kind === kind);
      const automatic = rows.filter((r) => r.rows > 0);
      const times = rows.map((r) => r.ms).sort((a, b) => a - b);
      const summary = {
        target: manual ? "manual" : "lines",
        pages: rows.length,
        manual: rows.length - automatic.length,
        p50_ms: Number(times[Math.ceil(times.length * 0.5) - 1].toFixed(2)),
        p95_ms: Number(times[Math.ceil(times.length * 0.95) - 1].toFixed(2)),
      };
      if (manual) summary.false_automatic = automatic.length;
      else
        Object.assign(summary, {
          complete: automatic.filter(
            (r) => r.count === r.rows && !r.clipped && !r.divided,
          ).length,
          wrong_count: automatic.filter((r) => r.count !== r.rows).length,
          clipped_rows: automatic.reduce((m, r) => m + r.clipped, 0),
          measured_words: automatic.reduce((m, r) => m + r.words, 0),
          split_words: automatic.reduce((m, r) => m + r.divided, 0),
        });
      report.groups[kind] = summary;
    }
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await browser.close();
  }
})().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
