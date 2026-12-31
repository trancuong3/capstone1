import { makePageFile } from "@/test/fixtures/page-photo";
import { scanWords } from "@/test/fixtures/scan-words";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { BookScannerScreen } from "@/components/reading/book-scanner-screen";
import { CameraPreview } from "@/components/reading/camera-preview";
import {
  readStoredScanJobId,
  writeStoredScanJobId,
} from "@/lib/cache/scan-job-storage";
import { withholdEdition } from "@/lib/offline/reviewed-edition";
import { setChildModeLockedForUser } from "@/lib/security/child-mode-lock";
import * as pageStability from "@/lib/reading/scan-page-stability";
import {
  computeOcrOptimalDimensions,
  preprocessScanImage,
  readJpegExifOrientation,
} from "@/lib/reading/scan-image-preprocess";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";
import { WithSelectedChild } from "@/test/fixtures/selected-child-test-provider";

const { pushMock, replaceMock } = vi.hoisted(() => ({
  pushMock: vi.fn(),
  replaceMock: vi.fn(),
}));
vi.mock("@/hooks/use-auth-runtime", () => ({
  useAuthRuntime: () => ({ initialUserId: "parent-a", session: null }),
}));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: pushMock, replace: replaceMock }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "mobile-ocr-test-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

const BOOK_ID = "60ffdba4-1790-482a-963a-a7351e5ea58a";
const PAGE_ID = "77777777-7777-4777-8777-777777777777";
const REV_ID = "88888888-8888-4888-8888-888888888888";

function jpegPage(orientation: number) {
  const header = new Uint8Array(buildJpegWithExifOrientation(orientation));
  return new File(
    [
      header.slice(0, -2),
      Uint8Array.from([
        255, 192, 0, 11, 8, 1, 64, 1, 224, 1, 1, 17, 0, 255, 218, 0, 8, 1, 1, 0,
        0, 63, 0, 0, 60, 130, 255, 217,
      ]),
    ],
    "page.jpg",
    { type: "image/jpeg" },
  );
}

function stubCanvas() {
  const transform = vi.fn();
  const drawImage = vi.fn();
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({
    save: vi.fn(),
    restore: vi.fn(),
    fillRect: vi.fn(),
    transform,
    drawImage,
  } as unknown as CanvasRenderingContext2D);
  const encode = vi
    .spyOn(HTMLCanvasElement.prototype, "toBlob")
    .mockImplementation((callback) =>
      callback(new Blob(["rendered"], { type: "image/jpeg" })),
    );
  return { encode, transform, drawImage };
}

function cameraFixture() {
  const track = {
    readyState: "live",
    stop: vi.fn(),
    addEventListener: vi.fn(),
  };
  const stream = {
    getVideoTracks: () => [track],
    getTracks: () => [track],
  } as unknown as MediaStream;
  const getUserMedia = vi.fn(async () => stream);
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia },
  });
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "readyState", "get").mockReturnValue(4);
  return { track, stream, getUserMedia };
}

function buildJpegWithExifOrientation(orientation: number): ArrayBuffer {
  // Minimal valid JPEG SOI + APP1 Exif (little-endian II) + Orientation tag 0x0112 + EOI
  const buf = new ArrayBuffer(40);
  const view = new DataView(buf);
  view.setUint16(0, 0xffd8, false); // SOI
  view.setUint16(2, 0xffe1, false); // APP1
  view.setUint16(4, 34, false); // APP1 length
  view.setUint32(6, 0x45786966, false); // "Exif"
  view.setUint16(10, 0x0000, false); // "\0\0"
  // TIFF header at offset 12
  view.setUint16(12, 0x4949, false); // "II" little-endian
  view.setUint16(14, 0x002a, true); // TIFF magic 42
  view.setUint32(16, 8, true); // IFD0 offset = 8 -> byte 20
  view.setUint16(20, 1, true); // 1 directory entry
  view.setUint16(22, 0x0112, true); // Orientation tag
  view.setUint16(24, 3, true); // SHORT
  view.setUint32(26, 1, true); // count = 1
  view.setUint16(30, orientation, true); // value
  view.setUint32(34, 0, true); // next IFD = 0
  view.setUint16(38, 0xffd9, false); // EOI
  return buf;
}

const scanText = "Cánh đồng lúa chín vàng rực dưới nắng thu.";
const scanTokens = scanWords(scanText);
const ocrSuccessPayload = {
  scan_job_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  request_id: "req-mobile-ocr-01",
  idempotency_key: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  status: "SUCCEEDED",
  ocr_text: scanText,
  word_count: scanTokens.length,
  words: scanTokens,
  provenance: {
    engine: "paddleocr_vietocr_dual",
    device: "cpu",
    engine_statuses: {
      paddleocr: "success",
      vietocr: "success",
      tesseract: "success",
    },
    model_profile: "FLOW1_EXTERNAL_TRDG",
    checkpoint_sha256: "200edce4",
    model_load_status: "loaded",
    cloud_ocr_used: false,
    elapsed_ms: 1450,
  },
  review_status: "VERIFIED_IMAGE" as const,
  matched: true,
  matched_book_id: BOOK_ID,
  matched_book_title: "Tiếng Việt Lớp 2",
  match_confidence: 1,
  matched_page: {
    page_id: PAGE_ID,
    page_revision_id: REV_ID,
    page_number: 3,
    confidence: 1,
    width: 1536,
    height: 2048,
    words: scanTokens,
  },
  message: "Đã khớp Trang 3.",
};

beforeEach(() => {
  installApiFetchFixture();
  pushMock.mockReset();
  replaceMock.mockReset();
});

afterEach(() => {
  act(() => setChildModeLockedForUser("parent-a", false));
  writeStoredScanJobId("parent-a", null, TEST_CHILD_ID, BOOK_ID);
  writeStoredScanJobId("parent-a", null, TEST_CHILD_ID);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Mobile Book Scanner & EXIF/Resolution OCR Pre-processing", () => {
  it.each([
    [4, false, false],
    [6, false, false],
    [0, true, false],
    [2, true, false],
    [0, false, true],
    [2, false, true],
  ] as const)(
    "checks 16-bit PNG color type %i, transparency key %s before rounding to canvas pixels",
    async (color, keyed, safe) => {
      const bytes = new Uint8Array(70);
      const view = new DataView(bytes.buffer);
      const tag = (at: number, value: string) =>
        bytes.set(new TextEncoder().encode(value), at);
      bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
      view.setUint32(8, 13);
      tag(12, "IHDR");
      const width = color === 4 || color === 0 ? 40 : 2200;
      view.setUint32(16, width);
      view.setUint32(20, 3);
      bytes[24] = 16;
      bytes[25] = color;
      if (keyed) {
        const length = color === 0 ? 2 : 6;
        view.setUint32(33, length);
        tag(37, "tRNS");
        tag(49 + length, "IDAT");
      } else tag(37, "IDAT");
      const file = new File([bytes], "page.png", { type: "image/png" });
      const { encode } = stubCanvas();
      const decode = vi
        .fn()
        .mockResolvedValue({ width, height: 3, close: vi.fn() });
      vi.stubGlobal("createImageBitmap", decode);
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.clearRect = vi.fn();
      // 65534 and 65535 can both decode to an alpha byte of 255.
      ctx.getImageData = vi.fn(
        (_x, _y, w, h) =>
          ({ data: new Uint8ClampedArray(w * h * 4).fill(255) }) as ImageData,
      );
      const result = preprocessScanImage(file);
      if (safe) {
        await expect(result).resolves.toMatchObject({
          wasTransformed: width > 2000,
        });
      } else {
        await expect(result).rejects.toMatchObject({
          name: "ScanImagePreparationError",
        });
        expect(decode).not.toHaveBeenCalled();
        expect(encode).not.toHaveBeenCalled();
      }
    },
  );

  it.each(["APNG", "animated WebP", "incomplete PNG", "renamed GIF"])(
    "never flattens %s into a single reviewed JPEG",
    async (format) => {
      const bytes = new Uint8Array(68);
      const view = new DataView(bytes.buffer);
      const tag = (at: number, value: string) =>
        bytes.set(new TextEncoder().encode(value), at);
      if (format === "animated WebP") {
        tag(0, "RIFF");
        view.setUint32(4, bytes.length - 8, true);
        tag(8, "WEBPVP8X");
        view.setUint32(16, 10, true);
        bytes[20] = 2;
        tag(30, "ANIM");
      } else if (format === "renamed GIF") {
        tag(0, "GIF89a");
      } else {
        bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        view.setUint32(8, 13);
        tag(12, "IHDR");
        view.setUint32(33, format === "APNG" ? 8 : 120000);
        tag(37, format === "APNG" ? "acTL" : "iCCP");
        tag(57, "IDAT");
      }
      // Inspect the bytes even if the filename and MIME say JPEG.
      const file = new File([bytes], "page.jpg", { type: "image/jpeg" });
      const { encode } = stubCanvas();
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn().mockResolvedValue({
          width: 2400,
          height: 1080,
          close: vi.fn(),
        }),
      );
      await expect(preprocessScanImage(file)).rejects.toMatchObject({
        name: "ScanImagePreparationError",
      });
      expect(encode).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["png", "IDAT", true],
    ["png", "acTL", false],
    ["webp", "VP8L", true],
    ["webp", "ANIM", false],
  ] as const)(
    "reads just the next %s header after large metadata before accepting %s",
    async (format, chunk, safe) => {
      const png = format === "png";
      const metadataSize = 66_007;
      const next = png ? 33 + 12 + metadataSize : 30 + 8 + metadataSize + 1;
      const bytes = new Uint8Array(next + 16);
      const view = new DataView(bytes.buffer);
      const tag = (at: number, value: string) =>
        bytes.set(new TextEncoder().encode(value), at);
      if (png) {
        bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        view.setUint32(8, 13);
        tag(12, "IHDR");
        bytes[24] = 8;
        bytes[25] = 2;
        view.setUint32(33, metadataSize);
        tag(37, "tEXt");
      } else {
        tag(0, "RIFF");
        view.setUint32(4, bytes.length - 8, true);
        tag(8, "WEBPVP8X");
        view.setUint32(16, 10, true);
        tag(30, "ICCP");
        view.setUint32(34, metadataSize, true);
      }
      tag(100, "IDATacTLANIMVP8L");
      tag(next + (png ? 4 : 0), chunk);
      const file = new File([bytes], "page." + format, {
        type: "image/" + format,
      });
      const slices = vi.spyOn(file, "slice");
      const { encode } = stubCanvas();
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn().mockResolvedValue({
          width: 2080,
          height: 100,
          close: vi.fn(),
        }),
      );
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.clearRect = vi.fn();
      ctx.getImageData = vi.fn(
        (_x, _y, w, h) =>
          ({
            data: new Uint8ClampedArray(w * h * 4).fill(255),
          }) as ImageData,
      );
      const result = preprocessScanImage(file);
      if (safe)
        await expect(result).resolves.toMatchObject({ wasTransformed: true });
      else
        await expect(result).rejects.toMatchObject({
          name: "ScanImagePreparationError",
        });
      expect(slices.mock.calls).toEqual([
        [0, 65_536],
        [next, next + 8],
      ]);
      expect(encode).toHaveBeenCalledTimes(safe ? 1 : 0);
    },
  );
  it.each(["png", "webp"])(
    "checks the very last original %s pixel for transparency before scaling",
    async (format) => {
      const bytes = new Uint8Array(46);
      const view = new DataView(bytes.buffer);
      const tag = (at: number, value: string) =>
        bytes.set(new TextEncoder().encode(value), at);
      if (format === "png") {
        bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
        view.setUint32(8, 13);
        tag(12, "IHDR");
        view.setUint32(16, 2050);
        view.setUint32(20, 3);
        bytes[24] = 8;
        bytes[25] = 6;
        tag(37, "IDAT");
      } else {
        tag(0, "RIFF");
        view.setUint32(4, bytes.length - 8, true);
        tag(8, "WEBPVP8L");
        view.setUint32(16, 26, true);
        bytes[20] = 0x2f;
        // The lossless alpha bit is only a hint, never proof of opacity.
        view.setUint32(21, 2049 + 2 * 16384, true);
      }
      const file = new File([bytes], "page." + format, {
        type: "image/" + format,
      });
      const { encode } = stubCanvas();
      const close = vi.fn();
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn().mockResolvedValue({ width: 2050, height: 3, close }),
      );
      let checked = 0;
      const ctx = document.createElement("canvas").getContext("2d")!;
      ctx.clearRect = vi.fn();
      ctx.getImageData = vi.fn((_x, _y, width, height) => {
        const data = new Uint8ClampedArray(width * height * 4).fill(255);
        checked += width * height;
        if (checked === 2050 * 3) data[data.length - 1] = 254;
        return { data } as ImageData;
      });
      await expect(preprocessScanImage(file)).rejects.toMatchObject({
        name: "ScanImagePreparationError",
      });
      expect(checked).toBe(2050 * 3);
      expect(close).toHaveBeenCalledOnce();
      expect(encode).not.toHaveBeenCalled();
    },
  );
  it.each(["QUEUED", "RUNNING"] as const)(
    "reports the scan stage without inventing a measured percentage for %s",
    async (status) => {
      const job = {
        job_id: REV_ID,
        child_id: TEST_CHILD_ID,
        worker_online: status === "RUNNING",
        status,
        created_at: "2026-12-22T10:00:00Z",
        updated_at: "2026-12-22T10:00:00Z",
        progress_pct: 55,
        result: null,
      };
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === `/profiles/children/${TEST_CHILD_ID}`)
          return Response.json(childFixture);
        if (path === "/reading/scan-page-ocr/jobs")
          return Response.json({
            worker_online: job.worker_online,
            jobs: [job],
          });
        if (path.endsWith(job.job_id)) return Response.json(job);
        return Response.json(null);
      });
      render(
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <AppServicesProvider>
            <BookScannerScreen />
          </AppServicesProvider>
        </WithSelectedChild>,
      );
      const waiting = await screen.findByTestId("async-ocr-job-card");
      expect(waiting).toHaveAttribute("data-ocr-job-status", status);
      if (status === "QUEUED") {
        expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
        expect(screen.getByTestId("ocr-worker-online-badge")).toBeVisible();
      } else {
        expect(screen.getByTestId("scanner-queued-progress")).toHaveTextContent(
          "Đang nhận diện chữ",
        );
      }
      expect(waiting).not.toHaveTextContent(/\d+\s*%/);
      expect(waiting.querySelector("[aria-valuenow]")).toBeNull();
    },
  );

  it("keeps a previous queued page in the list while the parent captures another one", async () => {
    const { track } = cameraFixture();
    const job = {
      job_id: REV_ID,
      child_id: TEST_CHILD_ID,
      status: "QUEUED",
      worker_online: true,
      created_at: "2026-12-22T10:00:00Z",
      updated_at: "2026-12-22T10:00:00Z",
      result: null,
    };
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/profiles/children/" + TEST_CHILD_ID)
        return Response.json(childFixture);
      if (path === "/reading/scan-page-ocr/jobs")
        return Response.json({ worker_online: true, jobs: [job] });
      if (path.endsWith(job.job_id))
        return Response.json({
          ...job,
          status: "RUNNING",
          worker_phase: "PAGE_REVIEW",
        });
      return Response.json(null);
    });
    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          <BookScannerScreen />
        </AppServicesProvider>
      </WithSelectedChild>,
    );
    expect(await screen.findByTestId("async-ocr-job-card")).toHaveAttribute(
      "data-ocr-job-status",
      "QUEUED",
    );
    fireEvent.click(screen.getByRole("button", { name: "Bật camera để quét" }));
    await screen.findByRole("button", { name: /Chụp & Quét ngay/i });
    expect(screen.queryByTestId("async-ocr-job-card")).toBeNull();
    expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
    expect(track.stop).not.toHaveBeenCalled();
    expect(
      apiFetchFixture.mock.calls.some(([, init]) => init?.method === "DELETE"),
    ).toBe(false);
  });

  it.each([
    "online",
    "immediate",
    "second-online",
    "during-lookup",
    "during-denied",
    "during-new-camera",
    "new-camera",
    "denied",
  ] as const)(
    "recovers the same lost receipt on reconnect without touching newer choices (%s)",
    async (scenario) => {
      const { getUserMedia } = cameraFixture();
      stubCanvas();
      let posts = 0,
        lookups = 0;
      let key = "";
      let releaseLookup!: () => void;
      const delayedLookup =
        scenario === "during-lookup" ||
        scenario === "during-denied" ||
        scenario === "during-new-camera";
      const job = {
        job_id: REV_ID,
        child_id: TEST_CHILD_ID,
        status: "RUNNING",
        worker_online: true,
        created_at: "2026-12-22T10:00:00Z",
        updated_at: "2026-12-22T10:00:00Z",
        result: null,
      };
      apiFetchFixture.mockImplementation(async (input, init) => {
        const path = new URL(String(input)).pathname;
        if (path === "/profiles/children/" + TEST_CHILD_ID)
          return Response.json(childFixture);
        if (path === "/reading/scan-page-ocr/jobs")
          return Response.json({ worker_online: true, jobs: [] });
        if (path === "/reading/match-page") {
          posts++;
          key = String((init?.body as FormData).get("idempotency_key"));
          if (scenario === "denied") return Response.json({}, { status: 403 });
          throw new TypeError("offline after send");
        }
        if (path === "/reading/scan-page-ocr/submissions/" + key) {
          lookups++;
          if (delayedLookup && lookups === 2) {
            await new Promise<void>((resolve) => {
              releaseLookup = resolve;
            });
            if (scenario === "during-denied")
              return Response.json({}, { status: 403 });
            throw new TypeError("the old connection failed");
          }
          if (lookups === 1 || (scenario === "second-online" && lookups === 2))
            throw new TypeError("still offline");
          return Response.json(job);
        }
        return Response.json({}, { status: 404 });
      });
      render(
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <AppServicesProvider>
            <BookScannerScreen />
          </AppServicesProvider>
        </WithSelectedChild>,
      );
      const start = () =>
        screen.findByRole("button", { name: "Bật camera để quét" });
      fireEvent.click(await start());
      const shutter = await screen.findByRole("button", {
        name: /Chụp & Quét ngay/i,
      });
      await waitFor(() => expect(shutter).toBeEnabled());
      // Reconnection can occur as soon as the scanner becomes available,
      // before React flushes passive effects for its new error state.
      let resumed = false;
      const observer = new MutationObserver(() => {
        if (!screen.queryByRole("button", { name: "Bật camera để quét" }))
          return;
        observer.disconnect();
        resumed = true;
        window.dispatchEvent(new Event("online"));
      });
      if (scenario === "immediate")
        observer.observe(document.body, { childList: true, subtree: true });
      fireEvent.click(shutter);
      try {
        await start();
      } finally {
        observer.disconnect();
      }
      expect(posts).toBe(1);
      if (scenario === "immediate") {
        expect(resumed).toBe(true);
        await waitFor(() => expect(lookups).toBe(2));
        await screen.findByTestId("scanner-queued-progress");
        expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(REV_ID);
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        return;
      }
      if (scenario !== "denied") {
        expect(lookups).toBe(1);
        expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(
          "camera:" + key,
        );
      }
      if (scenario === "new-camera") {
        fireEvent.click(await start());
        await screen.findByRole("button", { name: /Chụp & Quét ngay/i });
        expect(
          screen.getByRole("button", { name: /Tự động quét/i }),
        ).toHaveAttribute("aria-pressed", "false");
      }
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        window.dispatchEvent(new Event("online"));
      });
      if (delayedLookup) {
        await waitFor(() => expect(lookups).toBe(2));
        await act(async () => {
          window.dispatchEvent(new Event("offline"));
          window.dispatchEvent(new Event("online"));
          window.dispatchEvent(new Event("online"));
        });
        expect(lookups).toBe(2);
        if (scenario === "during-new-camera") {
          fireEvent.click(await start());
          await screen.findByRole("button", { name: /Chụp & Quét ngay/i });
        }
        await act(async () => releaseLookup());
        if (scenario === "during-lookup") {
          await screen.findByTestId("scanner-queued-progress");
          expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(REV_ID);
          expect(lookups).toBe(3);
        } else {
          expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
          expect(lookups).toBe(2);
          if (scenario === "during-denied")
            expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBeNull();
        }
        expect(posts).toBe(1);
        expect(getUserMedia).toHaveBeenCalledTimes(
          scenario === "during-new-camera" ? 2 : 1,
        );
        return;
      }
      if (scenario === "second-online") {
        await waitFor(() => expect(lookups).toBe(2));
        expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
        await act(async () => {
          window.dispatchEvent(new Event("online"));
        });
      }
      if (scenario === "online" || scenario === "second-online") {
        await waitFor(() =>
          expect(lookups).toBe(scenario === "online" ? 2 : 3),
        );
        await screen.findByTestId("scanner-queued-progress");
        expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(REV_ID);
      } else expect(screen.queryByTestId("scanner-queued-progress")).toBeNull();
      expect(lookups).toBe(
        { denied: 0, online: 2, "second-online": 3, "new-camera": 1 }[scenario],
      );
      expect(posts).toBe(1);
      expect(getUserMedia).toHaveBeenCalledTimes(
        scenario === "new-camera" ? 2 : 1,
      );
    },
  );

  it("does not let a late queue restore interrupt a camera chosen by the reader", async () => {
    const { track } = cameraFixture();
    let release!: (value: Response) => void;
    const delayed = new Promise<Response>((resolve) => {
      release = resolve;
    });
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`)
        return Response.json(childFixture);
      if (path === "/reading/scan-page-ocr/jobs") return delayed;
      return Response.json(null);
    });
    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          <BookScannerScreen />
        </AppServicesProvider>
      </WithSelectedChild>,
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Bật camera để quét" }),
    );
    await screen.findByRole("button", { name: /Chụp & Quét ngay/i });
    await act(async () =>
      release(
        Response.json({
          worker_online: true,
          jobs: [
            {
              job_id: REV_ID,
              child_id: TEST_CHILD_ID,
              status: "RUNNING",
              worker_online: true,
              worker_phase: "PAGE_REVIEW",
              created_at: "2026-12-22T10:00:00Z",
              updated_at: "2026-12-22T10:00:00Z",
            },
          ],
        }),
      ),
    );
    expect(track.stop).not.toHaveBeenCalled();
    expect(
      screen.getByRole("button", { name: /Chụp & Quét ngay/i }),
    ).toBeEnabled();
  });

  it.each(["idle", "failed"] as const)(
    "requires a fresh tap for the page camera after a child lock change while %s",
    async (state) => {
      const { getUserMedia, track } = cameraFixture();
      apiFetchFixture.mockImplementation(async (input) => {
        const path = new URL(String(input)).pathname;
        if (path === `/profiles/children/${TEST_CHILD_ID}`)
          return Response.json(childFixture);
        if (path === "/reading/scan-page-ocr/jobs")
          return Response.json({ worker_online: true, jobs: [] });
        return Response.json(null);
      });
      render(
        <WithSelectedChild childId={TEST_CHILD_ID}>
          <AppServicesProvider>
            <BookScannerScreen />
          </AppServicesProvider>
        </WithSelectedChild>,
      );
      const start = () =>
        screen.findByRole("button", { name: "Bật camera để quét" });
      if (state === "failed") {
        fireEvent.change(await screen.findByTestId("local-ocr-file-input"), {
          target: {
            files: [
              new File(["invalid"], "invalid.pdf", { type: "application/pdf" }),
            ],
          },
        });
      }
      await userEvent.setup().click(await start());
      expect(getUserMedia).toHaveBeenCalledOnce();
      act(() => setChildModeLockedForUser("parent-a", true));
      expect(track.stop).toHaveBeenCalledOnce();
      if (state === "failed")
        expect(screen.getByTestId("scan-unavailable")).toBeVisible();
      act(() => setChildModeLockedForUser("parent-a", false));
      expect(getUserMedia).toHaveBeenCalledOnce();
      await userEvent.setup().click(await start());
      expect(getUserMedia).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["decode", "context", "encode"] as const)(
    "does not return a tagged or rotated JPEG on %s failure",
    async (stage) => {
      const { encode } = stubCanvas();
      const close = vi.fn();
      vi.stubGlobal(
        "createImageBitmap",
        vi.fn(async () => {
          if (stage === "decode") throw new Error("cannot decode");
          return { width: 480, height: 320, close };
        }),
      );
      if (stage === "context")
        vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(null);
      if (stage === "encode") encode.mockImplementation((cb) => cb(null));
      await expect(preprocessScanImage(jpegPage(6))).rejects.toThrow();
      const upright = jpegPage(1);
      const safe = await preprocessScanImage(upright, { maxLongEdge: 200 });
      expect(safe.file).not.toBe(upright);
      expect(await safe.file.text()).not.toContain("Exif");
      expect(safe).toMatchObject({
        width: 480,
        height: 320,
        wasTransformed: true,
      });
      expect(close).toHaveBeenCalledTimes(stage === "decode" ? 0 : 2);
    },
  );

  it("redraws unreadable JPEG headers using native orientation and never uploads the original on failure", async () => {
    const input = jpegPage(6);
    vi.spyOn(input, "slice").mockImplementation(() => {
      throw new Error("header read unavailable");
    });
    const { transform, encode } = stubCanvas();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 320,
        height: 480,
        close: vi.fn(),
      })),
    );
    const prepared = await preprocessScanImage(input);
    expect(prepared.file).not.toBe(input);
    expect(prepared).toMatchObject({
      width: 320,
      height: 480,
      wasTransformed: true,
    });
    expect(transform).not.toHaveBeenCalled();
    encode.mockImplementation((cb) => cb(null));
    await expect(preprocessScanImage(input)).rejects.toThrow();
  });

  it.each(["loaded", "aborted", "failed"] as const)(
    "uses a temporary local image without createImageBitmap and releases it when %s",
    async (outcome) => {
      const { transform, drawImage } = stubCanvas();
      const controller = new AbortController();
      const createObjectURL = vi
        .fn<(input: Blob) => string>()
        .mockReturnValue("blob:local-test");
      const revokeObjectURL = vi.fn();
      vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });
      vi.stubGlobal("createImageBitmap", undefined);
      vi.stubGlobal(
        "Image",
        class {
          width = 480;
          height = 320;
          onload: (() => void) | null = null;
          onerror: (() => void) | null = null;
          removeAttribute = vi.fn();
          set src(_value: string) {
            if (outcome === "aborted") controller.abort();
            else if (outcome === "failed") this.onerror?.();
            else this.onload?.();
          }
        },
      );
      const result = preprocessScanImage(jpegPage(6), {
        signal: controller.signal,
      });
      if (outcome === "loaded") {
        await expect(result).resolves.toMatchObject({
          width: 320,
          height: 480,
          wasTransformed: true,
        });
        expect(transform).toHaveBeenCalledExactlyOnceWith(0, 1, -1, 0, 320, 0);
        expect(drawImage).toHaveBeenCalledOnce();
      } else {
        await expect(result).rejects.toMatchObject({
          name:
            outcome === "aborted" ? "AbortError" : "ScanImagePreparationError",
        });
        expect(drawImage).not.toHaveBeenCalled();
      }
      expect(revokeObjectURL).toHaveBeenCalledExactlyOnceWith(
        "blob:local-test",
      );
      expect(await createObjectURL.mock.calls[0][0].text()).not.toContain(
        "Exif",
      );
    },
  );

  it("releases a late camera grant once after pagehide, even with shared StrictMode effects", async () => {
    const { getUserMedia, track, stream } = cameraFixture();
    let grant!: (stream: MediaStream) => void;
    getUserMedia.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          grant = resolve;
        }),
    );
    const { unmount } = render(
      <StrictMode>
        <CameraPreview enableScanner />
      </StrictMode>,
    );
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    await act(async () => grant(stream));
    expect(
      screen.getByRole("button", { name: /Bật lại camera/i }),
    ).toBeEnabled();
    unmount();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(track.stop).toHaveBeenCalledTimes(1);
  });

  it("still retries an active overconstrained camera once, without audio", async () => {
    const { getUserMedia, track } = cameraFixture();
    getUserMedia.mockRejectedValueOnce(
      new DOMException("unsupported size", "OverconstrainedError"),
    );
    const { unmount } = render(<CameraPreview enableScanner />);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: /Chụp & Quét ngay/i }),
      ).toBeEnabled(),
    );
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(getUserMedia).toHaveBeenLastCalledWith({
      video: { facingMode: { ideal: "environment" } },
      audio: false,
    });
    unmount();
    expect(track.stop).toHaveBeenCalledOnce();
  });

  it("stops a pending capture before opening the file picker even if the tab stays visible", async () => {
    const { track } = cameraFixture();
    let finish!: BlobCallback;
    stubCanvas().encode.mockImplementation((cb) => {
      finish = cb;
    });
    const pickImage = vi.fn();
    const { container } = render(
      <CameraPreview enableScanner onPickDeviceImage={pickImage} />,
    );
    const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
    await waitFor(() => expect(shutter).toBeEnabled());
    const toggle = screen.getByRole("button", { name: /Tự động quét/i });
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(shutter);
    fireEvent.click(screen.getByRole("button", { name: /Chọn ảnh nét/i }));
    expect(pickImage).toHaveBeenCalledOnce();
    expect(track.stop).toHaveBeenCalledOnce();
    expect(track.stop.mock.invocationCallOrder[0]).toBeLessThan(
      pickImage.mock.invocationCallOrder[0],
    );
    expect(container.querySelector("video")).toBeNull();
    await act(async () => finish(new Blob(["late"], { type: "image/jpeg" })));
    expect(
      apiFetchFixture.mock.calls.some(([url]) =>
        String(url).includes("/match-page"),
      ),
    ).toBe(false);
    expect(
      screen.getByRole("button", { name: /Bật lại camera/i }),
    ).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /Bật lại camera/i }));
    await waitFor(() => expect(shutter).toBeEnabled());
    expect(toggle).toHaveAttribute("aria-pressed", "false");
  });

  it.each(["background", "unmount"] as const)(
    "does not request a fallback stream if constraints fail after %s",
    async (reason) => {
      const { getUserMedia } = cameraFixture();
      let fail!: (err: Error) => void;
      getUserMedia.mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            fail = reject;
          }),
      );
      const onUnavailable = vi.fn();
      const { unmount } = render(
        <CameraPreview enableScanner onCameraUnavailable={onUnavailable} />,
      );
      if (reason === "unmount") unmount();
      else
        act(() => {
          document.dispatchEvent(new Event("viread:android-background"));
        });
      await act(async () =>
        fail(new DOMException("stale", "OverconstrainedError")),
      );
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      expect(onUnavailable).not.toHaveBeenCalled();
    },
  );

  it.each([
    "queued",
    "wrong-child",
    "wrong-book",
    "contradictory",
    "no-proof",
  ] as const)(
    "hands one camera frame to review and closes capture for %s",
    async (scenario) => {
      const { track } = cameraFixture();
      stubCanvas();
      const submitted = vi.fn();
      const open = vi.fn();
      const job = {
        job_id: REV_ID,
        child_id: scenario === "wrong-child" ? "other" : TEST_CHILD_ID,
        book_id: scenario === "wrong-book" ? PAGE_ID : BOOK_ID,
        status: "QUEUED",
        worker_online: true,
        created_at: "2026-12-22T10:00:00Z",
        updated_at: "2026-12-22T10:00:00Z",
      };
      apiFetchFixture.mockImplementation(async () =>
        Response.json({
          framing_valid: true,
          matched: scenario === "no-proof",
          status_code: scenario === "no-proof" ? "MATCHED" : "SCAN_SUBMITTED",
          message: "Unverified draft",
          confidence: scenario === "no-proof" ? 0.95 : 0,
          review_status: ["contradictory", "no-proof"].includes(scenario)
            ? "VERIFIED_LIBRARY_PAGE"
            : null,
          matched_page:
            scenario === "no-proof"
              ? {
                  ...ocrSuccessPayload.matched_page,
                  text: scanText,
                  confidence: 0.95,
                }
              : null,
          book_id: scenario === "no-proof" ? BOOK_ID : null,
          scan_job: scenario === "no-proof" ? null : job,
        }),
      );
      const { container } = render(
        <CameraPreview
          actorId="parent-a"
          childId={TEST_CHILD_ID}
          bookId={BOOK_ID}
          enableScanner
          onScanSubmitted={submitted}
          onBookPageDetected={open}
        />,
      );
      const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
      await waitFor(() => expect(shutter).toBeEnabled());
      fireEvent.click(shutter);
      fireEvent.click(shutter);
      await waitFor(() => expect(track.stop).toHaveBeenCalledTimes(1));
      expect(apiFetchFixture).toHaveBeenCalledTimes(1);
      const body = apiFetchFixture.mock.calls[0][1]?.body as FormData;
      expect(body.get("child_id")).toBe(TEST_CHILD_ID);
      expect(body.get("idempotency_key")).toMatch(/^[a-f0-9-]{36}$/i);
      expect(body.getAll("file")).toHaveLength(1);
      expect(open).not.toHaveBeenCalled();
      if (scenario === "queued") expect(submitted).toHaveBeenCalledWith(job);
      else expect(submitted).not.toHaveBeenCalled();
      expect(container.querySelector("video, img")).toBeNull();
      expect(screen.queryByText(/Unverified draft|Cánh đồng/)).toBeNull();
    },
  );

  it.each(["background", "track-ended", "unmount", "legacy-webview"] as const)(
    "keeps one dispatched review separate from camera lifetime on %s",
    async (event) => {
      const { track, getUserMedia } = cameraFixture();
      stubCanvas();
      if (event === "legacy-webview")
        vi.stubGlobal("crypto", {
          getRandomValues: crypto.getRandomValues.bind(crypto),
        });
      let release!: (value: Response) => void;
      const receipt = new Promise<Response>((resolve) => {
        release = resolve;
      });
      const submitted = vi.fn();
      const pending = vi.fn();
      const unavailable = vi.fn();
      const pickImage = vi.fn();
      apiFetchFixture.mockImplementation(async () => receipt);
      const { unmount } = render(
        <CameraPreview
          actorId="parent-a"
          childId={TEST_CHILD_ID}
          enableScanner
          onScanSubmitted={submitted}
          onScanPending={pending}
          onScanUnavailable={unavailable}
          onPickDeviceImage={pickImage}
        />,
      );
      const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
      await waitFor(() => expect(shutter).toBeEnabled());
      fireEvent.click(shutter);
      await waitFor(() => expect(apiFetchFixture).toHaveBeenCalledTimes(1));
      const request = apiFetchFixture.mock.calls[0][1]!;
      expect((request.body as FormData).get("idempotency_key")).toMatch(
        /^[a-f0-9-]{36}$/i,
      );
      if (event === "background") {
        act(() => {
          document.dispatchEvent(new Event("viread:android-background"));
        });
      } else if (event === "track-ended") {
        act(() => {
          track.addEventListener.mock.calls.find(
            ([name]) => name === "ended",
          )![1]();
        });
      } else if (event === "unmount") unmount();
      if (event !== "legacy-webview") expect(track.stop).toHaveBeenCalledOnce();
      if (event !== "unmount") {
        expect(request.signal?.aborted).toBe(false);
        expect(pending).toHaveBeenLastCalledWith(true);
        expect(
          screen.queryByRole("button", { name: /Bật lại camera/i }),
        ).toBeNull();
        const picker = screen.queryByRole("button", { name: /Chọn ảnh nét/i });
        if (picker) fireEvent.click(picker);
        expect(pickImage).not.toHaveBeenCalled();
      }
      const job = {
        job_id: REV_ID,
        child_id: TEST_CHILD_ID,
        status: "QUEUED",
        worker_online: true,
        created_at: "2026-12-22T10:00:00Z",
        updated_at: "2026-12-22T10:00:00Z",
      };
      await act(async () => {
        release(
          Response.json({
            framing_valid: true,
            matched: false,
            status_code: "SCAN_SUBMITTED",
            confidence: 0,
            matched_page: null,
            message: "server-only",
            scan_job: job,
          }),
        );
      });
      if (event === "unmount") expect(submitted).not.toHaveBeenCalled();
      else {
        await waitFor(() => expect(submitted).toHaveBeenCalledWith(job));
        expect(pending).toHaveBeenLastCalledWith(false);
      }
      expect(unavailable).not.toHaveBeenCalled();
      expect(apiFetchFixture).toHaveBeenCalledOnce();
      expect(getUserMedia).toHaveBeenCalledOnce();
      if (event === "unmount") {
        const submittedId = (request.body as FormData).get("idempotency_key");
        expect(readStoredScanJobId("parent-a", TEST_CHILD_ID)).toBe(
          "camera:" + submittedId,
        );
        expect(readStoredScanJobId("parent-b", TEST_CHILD_ID)).toBeNull();
      }
    },
  );

  it.each([
    "recovered",
    "unknown",
    "wrong-child",
    "denied",
    "malformed",
  ] as const)(
    "resolves an uncertain camera receipt without uploading the page twice (%s)",
    async (scenario) => {
      const { track } = cameraFixture();
      stubCanvas();
      const submitted = vi.fn();
      const unavailable = vi.fn();
      const open = vi.fn();
      let key = "";
      apiFetchFixture.mockImplementation(async (_input, init) => {
        if (init?.method === "POST") {
          key = String((init.body as FormData).get("idempotency_key"));
          if (scenario === "denied") return Response.json({}, { status: 403 });
          if (scenario === "malformed")
            return Response.json({ matched: false });
          throw new TypeError("connection lost after upload");
        }
        if (scenario === "unknown") return Response.json({}, { status: 404 });
        return Response.json({
          job_id: REV_ID,
          child_id:
            scenario === "wrong-child" ? "another-child" : TEST_CHILD_ID,
          book_id: BOOK_ID,
          status: "RUNNING",
          worker_online: true,
          created_at: "2026-12-22T10:00:00Z",
          updated_at: "2026-12-22T10:00:00Z",
          result: null,
        });
      });
      render(
        <CameraPreview
          actorId="parent-a"
          childId={TEST_CHILD_ID}
          bookId={BOOK_ID}
          enableScanner
          onScanSubmitted={submitted}
          onScanUnavailable={unavailable}
          onBookPageDetected={open}
        />,
      );
      const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
      await waitFor(() => expect(shutter).toBeEnabled());
      fireEvent.click(shutter);
      await waitFor(() => expect(track.stop).toHaveBeenCalledOnce());
      const posts = apiFetchFixture.mock.calls.filter(
        ([, init]) => init?.method === "POST",
      );
      expect(posts).toHaveLength(1);
      const reads = apiFetchFixture.mock.calls.filter(
        ([, init]) => init?.method === "GET",
      );
      if (scenario === "denied" || scenario === "malformed")
        expect(reads).toHaveLength(0);
      else {
        expect(reads).toHaveLength(1);
        const lookup = new URL(String(reads[0][0]));
        expect(lookup.pathname).toBe(
          "/reading/scan-page-ocr/submissions/" + key,
        );
        expect(lookup.searchParams.get("child_id")).toBe(TEST_CHILD_ID);
        expect(lookup.searchParams.get("book_id")).toBe(BOOK_ID);
        expect(reads[0][1]?.body).toBeUndefined();
      }
      expect(readStoredScanJobId("parent-a", TEST_CHILD_ID, BOOK_ID)).toBe(
        scenario === "unknown" ? "camera:" + key : null,
      );
      if (scenario === "recovered") {
        expect(submitted).toHaveBeenCalledWith(
          expect.objectContaining({ job_id: REV_ID }),
        );
        expect(unavailable).not.toHaveBeenCalled();
      } else {
        expect(submitted).not.toHaveBeenCalled();
        expect(unavailable).toHaveBeenCalledOnce();
      }
      expect(open).not.toHaveBeenCalled();
    },
  );

  it.each(["background", "withdrawal"])(
    "reads only verified words without retaining the frame, then clears on %s",
    async (event) => {
      const { getUserMedia, track } = cameraFixture();
      stubCanvas();
      const snapshot = vi
        .spyOn(HTMLCanvasElement.prototype, "toDataURL")
        .mockReturnValue("data:image/jpeg;base64,AA==");
      apiFetchFixture.mockImplementation(async () =>
        Response.json({
          framing_valid: true,
          matched: true,
          status_code: "MATCHED",
          exact_image: true,
          review_status: "VERIFIED_LIBRARY_PAGE",
          message: "Unverified server message",
          book_id: BOOK_ID,
          confidence: 0.95,
          matched_page: {
            ...ocrSuccessPayload.matched_page,
            text: scanText,
            confidence: 0.95,
          },
          spotlight_lines: [
            {
              line_index: 0,
              word_count: 1,
              text: "Unverified projected text",
              points: [
                [0, 0],
                [1, 0],
                [1, 1],
                [0, 1],
              ],
            },
          ],
        }),
      );
      const { container } = render(
        <CameraPreview actorId="parent-a" enableScanner />,
      );
      const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
      await waitFor(() => expect(shutter).toBeEnabled());
      fireEvent.click(screen.getByTestId("toggle-spotlight-hold-btn"));
      fireEvent.click(shutter);
      await screen.findByTestId("camera-line-spotlight-overlay");
      expect(container.querySelector("img, video")).toBeNull();
      expect(container.querySelector("canvas")?.width).toBe(0);
      expect(snapshot).not.toHaveBeenCalled();
      expect(
        screen.getByText("Cánh đồng lúa chín vàng rực"),
      ).toBeInTheDocument();
      expect(screen.queryByText("Unverified projected text")).toBeNull();
      expect(screen.queryByText("Unverified server message")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Dòng tiếp" }));
      expect(screen.getByText("dưới nắng thu.")).toBeInTheDocument();
      expect(track.stop).toHaveBeenCalledTimes(1);
      if (event === "withdrawal") {
        act(() => withholdEdition("parent-b", BOOK_ID));
        expect(
          screen.getByTestId("camera-line-spotlight-overlay"),
        ).toBeVisible();
        act(() => withholdEdition("parent-a", BOOK_ID));
        expect(screen.queryByText("dưới nắng thu.")).toBeNull();
        expect(
          screen.queryByTestId("camera-line-spotlight-overlay"),
        ).toBeNull();
        expect(getUserMedia).toHaveBeenCalledTimes(1);
        expect(
          screen.getByRole("link", { name: /Chọn sách từ thư viện/ }),
        ).toBeVisible();
        return;
      }
      act(() => {
        document.dispatchEvent(new Event("viread:android-background"));
      });
      fireEvent.click(screen.getByRole("button", { name: /Bật lại camera/i }));
      await waitFor(() => expect(getUserMedia).toHaveBeenCalledTimes(2));
      await waitFor(() =>
        expect(
          screen.getByRole("button", { name: /Chụp & Quét ngay/i }),
        ).toBeEnabled(),
      );
      expect(container.querySelector("video")?.srcObject).toBeTruthy();
      expect(container.querySelector("img")).toBeNull();
      expect(screen.queryByTestId("camera-line-spotlight-overlay")).toBeNull();
    },
  );

  it.each([
    "old-server",
    "wrong-book",
    "missing-word",
    "changed-accent",
    "retired",
    "gone",
    "malformed",
    "conflicting-status",
    "unmatched-page",
    "unmatched-review",
    "unmatched-lines",
  ] as const)(
    "stops the camera and offers the library without showing a %s match",
    async (reason) => {
      const { track } = cameraFixture();
      stubCanvas();
      const open = vi.fn();
      apiFetchFixture.mockImplementation(async () => {
        if (reason === "retired")
          return Response.json({ detail: "held" }, { status: 409 });
        if (reason === "gone")
          return Response.json({ detail: "Unverified match" }, { status: 410 });
        if (reason === "malformed")
          return Response.json({ message: "Unverified match" });
        if (reason === "conflicting-status" || reason.startsWith("unmatched-"))
          return Response.json({
            framing_valid: true,
            matched: false,
            status_code:
              reason === "conflicting-status" ? "MATCHED" : "LOW_CONFIDENCE",
            review_status:
              reason === "unmatched-review" ? "VERIFIED_LIBRARY_PAGE" : null,
            message: "Unverified match",
            confidence: 0.3,
            matched_page:
              reason === "unmatched-page"
                ? ocrSuccessPayload.matched_page
                : null,
            spotlight_lines:
              reason === "unmatched-lines"
                ? [
                    {
                      line_index: 0,
                      word_count: 1,
                      text: "Unverified match",
                      points: [
                        [0, 0],
                        [1, 0],
                        [1, 1],
                        [0, 1],
                      ],
                    },
                  ]
                : [],
          });
        return Response.json({
          framing_valid: true,
          matched: true,
          status_code: "MATCHED",
          exact_image: true,
          review_status:
            reason === "old-server" ? undefined : "VERIFIED_LIBRARY_PAGE",
          message: "Unverified match",
          book_id: reason === "wrong-book" ? PAGE_ID : BOOK_ID,
          confidence: 0.95,
          matched_page: {
            ...ocrSuccessPayload.matched_page,
            confidence: 0.95,
            text:
              reason === "changed-accent"
                ? scanText.replace("Cánh", "Canh")
                : scanText,
            words: reason === "missing-word" ? scanTokens.slice(1) : scanTokens,
          },
        });
      });
      const { container } = render(
        <CameraPreview
          enableScanner
          actorId="parent-a"
          bookId={BOOK_ID}
          onBookPageDetected={open}
        />,
      );
      const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
      await waitFor(() => expect(shutter).toBeEnabled());
      fireEvent.click(shutter);
      await screen.findByRole("link", { name: /Chọn sách từ thư viện/ });
      expect(track.stop).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
      expect(container.querySelector("img, video")).toBeNull();
      expect(screen.queryByText(/Unverified match|Cánh đồng/)).toBeNull();
      expect(apiFetchFixture).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["TOO_DARK", "Đưa sách ra chỗ sáng hơn nhé."],
    ["TOO_BLURRY", "Giữ yên trang sách nhé."],
    ["LOW_CONFIDENCE", "Giữ yên trang sách nhé."],
  ] as const)(
    "uses local guidance for %s without showing draft text",
    async (status, guidance) => {
      const { track } = cameraFixture();
      stubCanvas();
      apiFetchFixture.mockImplementation(async () =>
        Response.json({
          framing_valid: status === "LOW_CONFIDENCE",
          matched: false,
          status_code: status,
          message: "Unverified draft content",
          confidence: 0,
          matched_page: null,
        }),
      );
      render(<CameraPreview actorId="parent-a" enableScanner />);
      const shutter = screen.getByRole("button", { name: /Chụp & Quét ngay/i });
      await waitFor(() => expect(shutter).toBeEnabled());
      fireEvent.click(shutter);
      await screen.findByText(guidance);
      expect(screen.queryByText(/Unverified draft/)).toBeNull();
      expect(track.stop).not.toHaveBeenCalled();
    },
  );

  it.each(["button", "frame failure"])(
    "keeps automatic uploads off after a manual retry following a service pause (%s)",
    async (mode) => {
      const schedule = vi.spyOn(pageStability, "schedulePageScan");
      cameraFixture();
      stubCanvas();
      apiFetchFixture
        .mockResolvedValueOnce(
          Response.json({ detail: "Unverified draft" }, { status: 503 }),
        )
        .mockResolvedValueOnce(
          Response.json({
            framing_valid: true,
            matched: false,
            status_code: "LOW_CONFIDENCE",
            confidence: 0.2,
            message: "Unverified draft",
            matched_page: null,
          }),
        );
      render(<CameraPreview actorId="parent-a" enableScanner />);
      const toggle = screen.getByRole("button", { name: /Tự động quét/i });
      await waitFor(() => {
        expect(toggle).toBeEnabled();
        // The enabled DOM can commit before the passive auto-scan effect.
        // Wait for the actual scheduler registration before simulating its hint.
        expect(schedule.mock.lastCall?.[3]).toEqual(expect.any(Function));
      });
      if (mode === "button") fireEvent.click(toggle);
      else {
        const hint = schedule.mock.lastCall?.[3];
        if (!hint) throw new Error("Automatic scan did not register its hint");
        act(() => hint("manual"));
        expect(screen.getByTestId("camera-page-guidance")).toHaveTextContent(
          "Khi trang rõ, con bấm Chụp nhé.",
        );
      }
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      const schedulesWhileEnabled = schedule.mock.calls.length;
      fireEvent.click(
        screen.getByRole("button", { name: /Chụp & Quét ngay/i }),
      );
      const retry = await screen.findByRole("button", { name: "Thử quét lại" });
      fireEvent.click(retry);
      await screen.findByText("Giữ yên trang sách nhé.");
      expect(toggle).toHaveAttribute("aria-pressed", "false");
      expect(screen.queryByText(/Đang tìm trang|Unverified draft/)).toBeNull();
      expect(apiFetchFixture).toHaveBeenCalledTimes(2);
      expect(schedule).toHaveBeenCalledTimes(schedulesWhileEnabled);
    },
  );

  it("keeps the compressed image and color profile while dropping pre-scan private metadata", async () => {
    const decode = vi.fn();
    vi.stubGlobal("createImageBitmap", decode);
    const raw = new Uint8Array(buildJpegWithExifOrientation(1));
    const icc = [255, 226, 0, 5, 35, 36, 37];
    const image = [
      255, 194, 0, 11, 8, 3, 0, 4, 0, 1, 1, 17, 0, 255, 218, 0, 8, 1, 1, 0, 0,
      63, 0, 0, 60, 130, 255, 0, 14, 255, 217,
    ];
    const file = new File(
      [
        Uint8Array.from([
          ...raw.subarray(0, -2),
          ...icc,
          255,
          225,
          0,
          6,
          88,
          77,
          80,
          33,
          255,
          237,
          0,
          6,
          73,
          80,
          84,
          67,
          255,
          254,
          0,
          5,
          65,
          66,
          67,
          ...image,
        ]),
      ],
      "page.jpg",
      { type: "image/jpeg", lastModified: 100 },
    );
    const r = await preprocessScanImage(file);
    expect(r).toMatchObject({
      width: 1024,
      height: 768,
      wasTransformed: true,
      exifOrientation: 1,
    });
    expect(r.file.lastModified).toBe(100);
    expect(new Uint8Array(await r.file.arrayBuffer())).toEqual(
      Uint8Array.from([255, 216, ...icc, ...image]),
    );
    expect((await preprocessScanImage(r.file)).file).toBe(r.file);
    expect(decode).not.toHaveBeenCalled();
  });

  it("respects big endian EXIF and ignores a malformed IFD that crosses the APP1 boundary", () => {
    const bytes = buildJpegWithExifOrientation(8);
    const view = new DataView(bytes);
    view.setUint16(12, 0x4d4d);
    view.setUint16(14, 42);
    view.setUint32(16, 8);
    view.setUint16(20, 1);
    view.setUint16(22, 0x112);
    view.setUint16(24, 3);
    view.setUint32(26, 1);
    view.setUint16(30, 8);
    expect(readJpegExifOrientation(bytes)).toBe(8);
    view.setUint16(4, 16);
    expect(readJpegExifOrientation(bytes)).toBe(1);
    for (let i = 0; i < bytes.byteLength; i++)
      expect(readJpegExifOrientation(bytes.slice(0, i))).toBe(1);
  });

  it("never treats a truncated header as a compact scan and cancels an outstanding decode", async () => {
    const controller = new AbortController();
    const close = vi.fn();
    const decode = vi.fn(async () => {
      controller.abort();
      return { width: 480, height: 320, close };
    });
    vi.stubGlobal("createImageBitmap", decode);
    const input = new File(
      [
        Uint8Array.from([
          255, 216, 255, 192, 0, 11, 8, 1, 64, 1, 224, 1, 1, 17, 0, 255, 225,
          255, 255, 69,
        ]),
      ],
      "incomplete.jpg",
      { type: "image/jpeg" },
    );
    await expect(
      preprocessScanImage(input, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(decode).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it("parses JPEG EXIF orientation 1..8 and computes upright OCR-optimal dimensions", () => {
    for (const expected of [1, 3, 6, 8]) {
      const buf = buildJpegWithExifOrientation(expected);
      expect(readJpegExifOrientation(buf)).toBe(expected);
    }

    // 4032x3024 raw sensor landscape rotated 90 CW (EXIF 6) -> 1536x2048 upright portrait
    const rotated = computeOcrOptimalDimensions(4032, 3024, 6, 2048);
    expect(rotated.swappedAxes).toBe(true);
    expect(rotated.scaled).toBe(true);
    expect(rotated.width).toBe(1536);
    expect(rotated.height).toBe(2048);

    // Compact upright 1200x1600 page -> untouched dimensions
    const compact = computeOcrOptimalDimensions(1200, 1600, 1, 2048);
    expect(compact.swappedAxes).toBe(false);
    expect(compact.scaled).toBe(false);
    expect(compact.width).toBe(1200);
    expect(compact.height).toBe(1600);
  });

  it("normalizes an oversized EXIF-rotated 48MP phone photo before sending to local OCR", async () => {
    const closeBitmap = vi.fn();
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn(async () => ({
        width: 4000,
        height: 3000,
        close: closeBitmap,
      })),
    );

    const transformSpy = vi.fn();
    const drawImageSpy = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          fillStyle: "",
          imageSmoothingEnabled: true,
          imageSmoothingQuality: "high",
          fillRect: vi.fn(),
          save: vi.fn(),
          restore: vi.fn(),
          transform: transformSpy,
          drawImage: drawImageSpy,
        }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation(
      function (this: HTMLCanvasElement, cb: BlobCallback) {
        cb(new Blob(["optimized-upright-jpeg"], { type: "image/jpeg" }));
      },
    );

    const exifBytes = buildJpegWithExifOrientation(6);
    const rawCameraPhoto = new File([exifBytes], "IMG_20261122.JPG", {
      type: "image/jpeg",
    });

    const prepared = await preprocessScanImage(rawCameraPhoto);
    const source = vi.mocked(createImageBitmap).mock.calls[0][0] as Blob;
    expect(readJpegExifOrientation(await source.arrayBuffer())).toBe(1);
    expect(prepared.wasTransformed).toBe(true);
    expect(prepared.exifOrientation).toBe(6);
    expect(prepared.width).toBe(1536);
    expect(prepared.height).toBe(2048);
    expect(prepared.file.type).toBe("image/jpeg");
    expect(prepared.file.name).toBe("IMG_20261122.jpg");
    expect(transformSpy).toHaveBeenCalledWith(0, 1, -1, 0, 1536, 0);
    expect(drawImageSpy).toHaveBeenCalled();
    expect(closeBitmap).toHaveBeenCalled();

    // PDF and DOCX files MUST pass through untouched
    const pdfFile = new File(["%PDF-1.7"], "sach.pdf", {
      type: "application/pdf",
    });
    const pdfPrepared = await preprocessScanImage(pdfFile);
    expect(pdfPrepared.wasTransformed).toBe(false);
    expect(pdfPrepared.file).toBe(pdfFile);
  });

  it("renders portrait-first viewport, avoids overlapping auto-scan spam, and recovers camera on first tap after viread:android-background", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let activeTrackStop = vi.fn();
    let getUserMediaCalls = 0;

    Object.defineProperty(navigator, "mediaDevices", {
      configurable: true,
      value: {
        getUserMedia: vi.fn(async () => {
          getUserMediaCalls += 1;
          activeTrackStop = vi.fn();
          const track = {
            readyState: "live",
            stop: activeTrackStop,
            addEventListener: vi.fn(),
          };
          return {
            getVideoTracks: () => [track],
            getTracks: () => [track],
          } as unknown as MediaStream;
        }),
      },
    });

    Object.defineProperty(HTMLMediaElement.prototype, "readyState", {
      configurable: true,
      get: () => 4,
    });
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
      () =>
        ({
          drawImage: vi.fn(),
        }) as unknown as CanvasRenderingContext2D,
    );
    vi.spyOn(HTMLCanvasElement.prototype, "toBlob").mockImplementation((cb) => {
      cb(new Blob(["frame-jpeg"], { type: "image/jpeg" }));
    });

    let inFlightScans = 0;
    let maxConcurrentScans = 0;
    let totalScanCalls = 0;
    let resolveSlowScan: (() => void) | null = null;

    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === "/reading/match-page") {
        totalScanCalls += 1;
        inFlightScans += 1;
        maxConcurrentScans = Math.max(maxConcurrentScans, inFlightScans);
        await new Promise<void>((resolve) => {
          resolveSlowScan = resolve;
        });
        inFlightScans -= 1;
        return Response.json({
          framing_valid: true,
          matched: false,
          status_code: "LOW_CONFIDENCE",
          message: "Giữ sách yên thêm chút nữa.",
          confidence: 0.45,
          matched_page: null,
        });
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <AppServicesProvider>
        <CameraPreview enableScanner />
      </AppServicesProvider>,
    );

    const viewport = await screen.findByTestId("scanner-camera-viewport");
    expect(viewport.className).toContain("aspect-[3/4]");
    expect(viewport.className).toContain("sm:aspect-[16/10]");

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Chụp & Quét ngay/i }),
      ).not.toBeDisabled();
    });

    // Trigger manual shutter -> 1 scan in flight
    fireEvent.click(screen.getByRole("button", { name: /Chụp & Quét ngay/i }));
    await waitFor(() => expect(totalScanCalls).toBe(1));

    // Advance 6 seconds while scan #1 is still in flight -> sequential loop MUST NOT spam a 2nd overlapping request!
    await act(async () => {
      await vi.advanceTimersByTimeAsync(6000);
    });
    expect(totalScanCalls).toBe(1);
    expect(maxConcurrentScans).toBe(1);

    // Finish scan #1
    await act(async () => {
      resolveSlowScan?.();
    });

    // Simulate Android Activity entering background -> tracks stop immediately & "Bật lại camera" appears
    act(() => {
      document.dispatchEvent(new Event("viread:android-background"));
    });
    expect(activeTrackStop).toHaveBeenCalledTimes(1);

    const resumeBtn = await screen.findByRole("button", {
      name: /Bật lại camera/i,
    });
    // First tap on "Bật lại camera" immediately reacquires the camera without staying deadlocked!
    fireEvent.click(resumeBtn);
    await waitFor(() => expect(getUserMediaCalls).toBe(2));
    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Chụp & Quét ngay/i }),
      ).not.toBeDisabled();
    });
  });

  it("validates supported vs unsupported formats and supports native camera capture input", async () => {
    const user = userEvent.setup({ applyAccept: false });
    apiFetchFixture.mockImplementation(async (input) => {
      const path = new URL(String(input)).pathname;
      if (path === `/profiles/children/${TEST_CHILD_ID}`) {
        return Response.json(childFixture);
      }
      if (path === "/reading/scan-page-ocr/jobs") {
        return Response.json(
          {
            job_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
            child_id: TEST_CHILD_ID,
            status: "SUCCEEDED",
            worker_online: true,
            created_at: "2026-11-25T10:00:00Z",
            updated_at: "2026-11-25T10:00:01Z",
            result: ocrSuccessPayload,
          },
          { status: 202 },
        );
      }
      if (path === "/reading/scan-page-ocr") {
        return Response.json(ocrSuccessPayload);
      }
      throw new Error(`Unexpected path: ${path}`);
    });

    render(
      <WithSelectedChild childId={TEST_CHILD_ID}>
        <AppServicesProvider>
          <BookScannerScreen />
        </AppServicesProvider>
      </WithSelectedChild>,
    );

    await screen.findByRole("button", { name: /Chụp bằng Camera máy/i });
    const nativeInput = screen.getByTestId(
      "native-camera-ocr-input",
    ) as HTMLInputElement;
    expect(nativeInput).toHaveAttribute("capture", "environment");

    const fileInput = screen.getByTestId(
      "local-ocr-file-input",
    ) as HTMLInputElement;

    // Reject 0-byte file
    await user.upload(
      fileInput,
      new File([], "empty.jpg", { type: "image/jpeg" }),
    );
    expect(await screen.findByText(/Tệp ảnh bị rỗng/i)).toBeInTheDocument();

    // Reject unsupported executable
    await user.upload(
      fileInput,
      new File(["MZ"], "malware.exe", {
        type: "application/x-msdownload",
      }),
    );
    expect(
      await screen.findByText(/Định dạng ảnh chưa hỗ trợ/i),
    ).toBeInTheDocument();

    // A rotated JPEG that failed preparation must never reach either OCR endpoint.
    vi.stubGlobal(
      "createImageBitmap",
      vi.fn().mockRejectedValue(new Error("decode failed")),
    );
    await user.upload(fileInput, jpegPage(6));
    expect(
      await screen.findByText(/Chưa nhận diện được trang sách lúc này/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Thử lại với ảnh này/i }),
    ).toBeNull();
    expect(
      apiFetchFixture.mock.calls.some(
        ([url, init]) =>
          init?.method === "POST" &&
          String(url).includes("/reading/scan-page-ocr"),
      ),
    ).toBe(false);

    // Accept WebP mobile camera photo and complete OCR
    const webpFile = makePageFile("trang-3.webp");
    await user.upload(fileInput, webpFile);
    expect(await screen.findByTestId("local-ocr-text")).toHaveTextContent(
      "Cánh đồng lúa chín vàng rực dưới nắng thu.",
    );
  });
});
