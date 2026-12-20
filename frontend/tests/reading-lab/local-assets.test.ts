// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const read = vi.hoisted(() => vi.fn());
vi.mock("node:fs/promises", () => ({ readFile: read }));
import { GET } from "@/app/reading-lab-assets/[...asset]/route";

function get(asset: string[], host = "localhost:3000", encoding = "") {
  return GET(
    new Request("http://localhost/reading-lab-assets", {
      headers: { host, "Accept-Encoding": encoding },
    }),
    {
      params: Promise.resolve({ asset }),
    },
  );
}

describe("private local demo files", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
    read.mockReset().mockResolvedValue(Buffer.from([1, 2, 3]));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("never serves models on the deployed site", async () => {
    vi.stubEnv("NODE_ENV", "production");
    expect((await get(["noise", "encoder.int8.onnx"])).status).toBe(404);
    expect(
      (
        await get(
          ["wasm", "vision_wasm_module_internal.wasm"],
          "localhost",
          "br",
        )
      ).status,
    ).toBe(404);
    expect(read).not.toHaveBeenCalled();
  });
  it("allows only the pinned, static binaries in the private browser cache", async () => {
    const wasm = ["wasm", "vision_wasm_module_internal.wasm"];
    for (const name of [wasm, ["face_landmarker_reader.task"]]) {
      const response = await get(name, "localhost", "gzip, deflate, br");
      expect(response.headers.get("cache-control")).toContain(
        "private, max-age=86400",
      );
      expect(response.headers.get("content-encoding")).toBeNull();
    }
    expect((await get(wasm)).headers.get("content-type")).toBe(
      "application/wasm",
    );
    expect(
      (await get(["wasm", "vision_wasm_module_internal.wasm.br"])).status,
    ).toBe(404);
    expect((await get(["face_landmarker.task"])).status).toBe(404);
    expect((await get(["FACE_LANDMARKER_CHANGES.txt"])).status).toBe(200);
    expect(
      (await get(["comfort-vision-worker.mjs"])).headers.get("cache-control"),
    ).toContain("no-store");
  });
  it("rejects a remote host or any non-whitelisted file", async () => {
    for (const host of [
      "school.test",
      "127.0.0.1.example.org",
      "localhost.example.org",
      "localhost:3106.bad",
    ]) {
      expect((await get(["noise", "dpdfnet2.onnx"], host)).status).toBe(404);
    }
    for (const name of [
      ["..", "secret"],
      ["noise", "..", "tokens.txt"],
      ["noise/tokens.txt"],
      ["noise\\tokens.txt"],
      [".env"],
      ["noise", "extra.onnx"],
    ]) {
      expect((await get(name)).status).toBe(404);
    }
    expect(read).not.toHaveBeenCalled();
  });
  it("allows only known files with their correct type and no shared cache", async () => {
    for (const [file, type] of [
      ["noise/gtcrn.wasm", "application/wasm"],
      ["vision_bundle.mjs", "text/javascript"],
      ["noise/dpdfnet2.onnx", "application/octet-stream"],
    ]) {
      const result = await get(file.split("/"), "127.0.0.1:3106");
      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toContain(type);
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect(result.headers.get("cross-origin-resource-policy")).toBe(
        "same-origin",
      );
    }
    read.mockRejectedValueOnce(new Error("sensitive path"));
    const missing = await get(["noise", "tokens.txt"], "[::1]:3000");
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("");
  });
});
