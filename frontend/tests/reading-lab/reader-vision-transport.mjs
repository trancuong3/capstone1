/**
 * Exercise the local Next server over real HTTP, including raw wire bytes.
 * From frontend run node tests/reading-lab/reader-vision-transport.mjs.
 * This never opens a sensor or follows a redirect.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { get } from "node:http";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const server = new URL(
  process.env.VIREAD_LAB_ORIGIN || "http://127.0.0.1:3000",
);
assert(
  server.protocol === "http:" &&
    ["127.0.0.1", "localhost", "[::1]"].includes(server.hostname),
);
const base = new URL("/reading-comfort/v1/", server);
const files = [
  [
    "face_landmarker_reader.task",
    "application/octet-stream",
    "4edf2c158cd43791dbe44e172fc19888b83f280c11f6d84489d92a24e66c6a82",
  ],
  [
    "wasm/vision_wasm_module_internal.wasm",
    "application/wasm",
    "14066d89e6339d0a5957754adb33f95e2e8b68a1276183d77dc7125e360cf48f",
  ],
];

function request(name, encoding, options = {}) {
  return new Promise((resolve, reject) => {
    const req = get(
      new URL(name, base),
      {
        method: options.method || "GET",
        headers: { "Accept-Encoding": encoding, ...options.headers },
      },
      async (res) => {
        try {
          const pieces = [];
          for await (const chunk of res) pieces.push(chunk);
          resolve({
            status: res.statusCode,
            headers: res.headers,
            bytes: Buffer.concat(pieces),
          });
        } catch (err) {
          reject(err);
        }
      },
    );
    req.on("error", reject);
    req.setTimeout(30_000, () => req.destroy(new Error("Local asset timeout")));
  });
}

const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
for (const [name, mime, sha] of files) {
  const identity = await request(name, "identity");
  assert.equal(identity.status, 200);
  assert.equal(hash(identity.bytes), sha);
  if (name.endsWith(".task")) {
    assert(identity.bytes.length < 2_810_000);
    assert(!identity.bytes.includes(Buffer.from("face_blendshapes.tflite")));
    assert(
      identity.bytes.includes(Buffer.from("face_landmarks_detector.tflite")),
    );
    assert(identity.bytes.includes(Buffer.from("face_detector.tflite")));
  }
  assert.equal(identity.headers["content-encoding"], undefined);
  assert.equal(
    identity.headers["cache-control"],
    "private, max-age=2592000, immutable",
  );
  const compressed = await request(name, "gzip, deflate, br, zstd");
  assert.equal(compressed.status, 200);
  assert.equal(compressed.headers["content-encoding"], "br", name);
  assert.equal(compressed.headers["content-type"], mime);
  assert.equal(compressed.headers["x-content-type-options"], "nosniff");
  assert.equal(
    compressed.headers["cross-origin-resource-policy"],
    "same-origin",
  );
  assert.match(
    compressed.headers["content-security-policy"],
    /connect-src 'self'/,
  );
  assert.equal(
    compressed.headers["cache-control"],
    "private, max-age=2592000, immutable, no-transform",
  );
  assert.match(compressed.headers.vary, /Accept-Encoding/i);
  assert.match(identity.headers.vary, /Accept-Encoding/i);
  assert.equal(hash(brotliDecompressSync(compressed.bytes)), sha);
  assert(compressed.bytes.length < identity.bytes.length);
  if (identity.headers.etag && compressed.headers.etag)
    assert.notEqual(identity.headers.etag, compressed.headers.etag);
  for (const [encoding, br] of [
    ["br", true],
    ["gzip, BR;q=1.0", true],
    ["br;q=0.7, gzip", true],
    ["gzip", false],
    ["br;q=0", false],
    ["deflate, br; q=0.000, gzip", false],
    ["zebra", false],
    ["gzip, xbr", false],
    ["identity", false],
  ]) {
    const head = await request(name, encoding, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(
      head.headers["content-encoding"] === "br",
      br,
      name + " " + encoding,
    );
    assert.equal(head.bytes.length, 0);
  }
  const partial = await request(name, "br", {
    headers: { Range: "bytes=0-31" },
  });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers["content-encoding"], undefined);
  assert.deepEqual(partial.bytes, identity.bytes.subarray(0, 32));
  const fallback = await request(name, "gzip, br;q=0");
  assert.equal(fallback.status, 200);
  assert.notEqual(fallback.headers["content-encoding"], "br");
  const plain =
    fallback.headers["content-encoding"] === "gzip"
      ? gunzipSync(fallback.bytes)
      : fallback.bytes;
  assert.equal(hash(plain), sha);
  console.log(name, {
    bytes: identity.bytes.length,
    fallback: fallback.bytes.length,
    br: compressed.bytes.length,
  });
}
for (const name of [
  "comfort-vision-worker.mjs?v=18",
  "vision_bundle.mjs",
  "wasm/vision_wasm_module_internal.js",
]) {
  const script = await request(name, "br");
  assert.equal(script.status, 200);
  assert.notEqual(script.headers["content-encoding"], "br");
  assert.equal(script.headers["cache-control"], "private, max-age=86400");
}
console.log(
  "All encodings, MIME types, security headers, ranges and binary checksums verified.",
);
