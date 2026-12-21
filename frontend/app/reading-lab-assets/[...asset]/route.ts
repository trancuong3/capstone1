import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  fixtureCondition,
  type OcrExample,
} from "@/lib/reading-lab/ocr-examples";

// Lab models have separate redistribution terms. Never put them under public/
// or expose the rest of the research cache through a generic file server.
const files = new Set([
  "comfort-vision-worker.mjs",
  "face_landmarker_reader.task",
  "FACE_LANDMARKER_CHANGES.txt",
  "LICENSE",
  "NOTICE",
  "vision_bundle.mjs",
  "wasm/vision_wasm_module_internal.js",
  "wasm/vision_wasm_module_internal.wasm",
  "noise/audio-worker.mjs",
  "noise/decoder.onnx",
  "noise/demo-transcribe.js",
  "noise/denoise-core.mjs",
  "noise/dpdf-LICENSE.txt",
  "noise/dpdfnet2.onnx",
  "noise/encoder.int8.onnx",
  "noise/gtcrn-LICENSE.txt",
  "noise/gtcrn-wasm-LICENSE.txt",
  "noise/gtcrn.mjs",
  "noise/gtcrn.wasm",
  "noise/joiner.int8.onnx",
  "noise/ort-LICENSE.txt",
  "noise/ort-ThirdPartyNotices.txt",
  "noise/ort-wasm-simd-threaded.mjs",
  "noise/ort-wasm-simd-threaded.wasm",
  "noise/ort.wasm.min.mjs",
  "noise/rnnoise-COPYING.txt",
  "noise/rnnoise-web-core.mjs",
  "noise/rnnoise.mjs",
  "noise/shiguredo-LICENSE.txt",
  "noise/silero_vad_16k_op15.onnx",
  "noise/silero-LICENSE.txt",
  "noise/silero.mjs",
  "noise/tokens.txt",
  "noise/wiener.mjs",
]);

function contentType(asset: string) {
  if (asset === "ocr/examples.json") return "application/json; charset=utf-8";
  if (asset.endsWith(".png")) return "image/png";
  if (/\.m?js$/.test(asset)) return "text/javascript; charset=utf-8";
  if (asset.endsWith(".wasm")) return "application/wasm";
  if (asset.endsWith(".txt") || !asset.includes("."))
    return "text/plain; charset=utf-8";
  return "application/octet-stream";
}

// Only the synthetic pages named in the versioned benchmark are accessible.
// Neither real-photo manifests nor family uploads are part of this directory.
async function ocrAsset(name: string) {
  const id = name.slice(4, -4);
  const condition = fixtureCondition(id);
  if (name !== "ocr/examples.json" && (!condition || !name.endsWith(".png")))
    return null;
  const report = await readFile(
    path.resolve(
      process.cwd(),
      "../docs/research/viread-reading-lab/ocr-example-results.json",
    ),
  );
  if (name === "ocr/examples.json") return report;
  const { rows } = JSON.parse(report.toString("utf8")) as {
    rows: OcrExample[];
  };
  const row = rows.find((item) => item.id === id);
  if (!row || !condition || row.condition !== condition) return null;
  const file = await readFile(
    path.resolve(
      process.cwd(),
      "../backend/tests/fixtures/ocr",
      condition,
      id + ".png",
    ),
  );
  return createHash("sha256").update(file).digest("hex") === row.sha256
    ? file
    : null;
}

export async function GET(
  request: Request,
  { params }: { params: Promise<{ asset: string[] }> },
) {
  if (process.env.NODE_ENV !== "development")
    return new Response(null, { status: 404 });
  const host = request.headers.get("host") ?? "";
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(host))
    return new Response(null, { status: 404 });
  const parts = (await params).asset;
  const name = parts.join("/");
  const ocr = parts.length === 2 && parts[0] === "ocr";
  if (
    parts.some((item) => !/^[a-zA-Z0-9_.-]+$/.test(item)) ||
    (!ocr && !files.has(name))
  )
    return new Response(null, { status: 404 });
  try {
    const file = path.resolve(
      process.cwd(),
      "../.cache/reading-research/lab-assets",
      name,
    );
    const runtime = name === "wasm/vision_wasm_module_internal.wasm";
    // Only the two immutable binaries receive private browser caching. The
    // worker checks their SHA-256 before opening the camera. No preview,
    // script, OCR sample, sound or camera input is cached by this route.
    const pinned = runtime || name === "face_landmarker_reader.task";
    const data = ocr ? await ocrAsset(name) : await readFile(file);
    if (!data) return new Response(null, { status: 404 });
    return new Response(data, {
      headers: {
        "Content-Type": contentType(name),
        // This endpoint only serves localhost. Streaming the runtime as is
        // avoids compressing ~15 MB on the child's CPU during first setup.
        "Cache-Control": pinned
          ? "private, max-age=86400, no-transform"
          : "private, no-store",

        "Cross-Origin-Resource-Policy": "same-origin",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch {
    return new Response(null, { status: 404 });
  }
}
