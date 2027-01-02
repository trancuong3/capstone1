import { beforeEach, describe, expect, it, vi } from "vitest";
import { makePageFile } from "@/test/fixtures/page-photo";
import {
  assertPrivateUploadMetadata,
  preparePrivateBookUpload,
} from "@/lib/books/private-upload-file";

const { preparePhoto } = vi.hoisted(() => ({
  preparePhoto: vi.fn(),
}));
vi.mock("@/lib/reading/scan-image-upload", () => ({
  prepareScanForUpload: preparePhoto,
}));

const MB = 1024 * 1024;
const fakeFile = (name: string, type: string, size?: number) => {
  const file = new File(["fixture bytes"], name, { type });
  if (size !== undefined) Object.defineProperty(file, "size", { value: size });
  return file;
};

beforeEach(() => {
  preparePhoto.mockReset();
  preparePhoto.mockImplementation(async (file: File) => ({ file }));
});

describe("parent upload metadata preflight", () => {
  it.each([
    ["book.PDF", "application/pdf"],
    ["book.pdf", "application/x-pdf"],
    ["book.pdf", ""],
    [
      "book.DOCX",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    ["book.docx", "application/octet-stream"],
    ["book.docx", "binary/octet-stream"],
    ["scan.TIFF", "image/x-tiff"],
    ["scan.tif", ""],
    ["page.BMP", "image/x-ms-bmp"],
  ])("preserves document/bitmap %s (%s) verbatim", async (name, mime) => {
    const file = fakeFile(name, mime);
    expect(await preparePrivateBookUpload(file)).toBe(file);
    expect(preparePhoto).not.toHaveBeenCalled();
  });

  it.each([
    ["book.doc", "application/msword", 8, "legacyDocUnsupported"],
    ["book.docm", "", 8, "macroWordNotPermitted"],
    [
      "book.zip",
      "application/octet-stream",
      8,
      "unsupportedDocumentOrImageFormat",
    ],
    ["book.pdf", "image/png", 8, "fileContentMismatch"],
    ["book.pdf", "application/pdf", 0, "uploadedDocumentEmpty"],
    ["book.pdf", "", 50 * MB + 1, "documentExceeds50Mb"],
    [
      "book.docx",
      "application/octet-stream",
      50 * MB + 1,
      "documentExceeds50Mb",
    ],
    ["book.tiff", "image/tiff", 50 * MB + 1, "documentExceeds50Mb"],
    ["page.bmp", "image/bmp", 12 * MB + 1, "imageExceeds12Mb"],
    ["page.webp", "image/png", 8, "fileContentMismatch"],
  ])(
    "rejects invalid metadata for %s before upload/decoding",
    async (name, mime, size, key) => {
      await expect(
        preparePrivateBookUpload(fakeFile(name, mime, size)),
      ).rejects.toMatchObject({ key });
      expect(preparePhoto).not.toHaveBeenCalled();
    },
  );

  it("permits exact size boundaries and large camera photos that optimize below 12 MB", async () => {
    expect(() =>
      assertPrivateUploadMetadata(fakeFile("book.pdf", "", 50 * MB)),
    ).not.toThrow();
    expect(() =>
      assertPrivateUploadMetadata(fakeFile("book.tiff", "image/tiff", 50 * MB)),
    ).not.toThrow();
    expect(() =>
      assertPrivateUploadMetadata(fakeFile("page.bmp", "image/bmp", 12 * MB)),
    ).not.toThrow();
    const raw = fakeFile("camera.JPG", "image/pjpeg", 20 * MB);
    const optimized = fakeFile("camera.jpg", "image/jpeg", 12 * MB);
    preparePhoto.mockResolvedValueOnce({ file: optimized });
    expect(await preparePrivateBookUpload(raw)).toBe(optimized);
    expect(preparePhoto).toHaveBeenCalledWith(raw, { signal: undefined });
    preparePhoto.mockResolvedValueOnce({
      file: fakeFile("camera.jpg", "image/jpeg", 12 * MB + 1),
    });
    await expect(preparePrivateBookUpload(raw)).rejects.toMatchObject({
      key: "imageExceeds12Mb",
    });
    await expect(
      preparePrivateBookUpload(raw, { optimizePhotos: false }),
    ).rejects.toMatchObject({ key: "imageExceeds12Mb" });
  });

  it.each([true, false])(
    "normalizes a signature-checked legacy PNG alias without changing its bytes (photo optimization: %s)",
    async (optimizePhotos) => {
      const original = makePageFile("example.png");
      const alias = new File([original], "example.png", {
        type: "image/x-png",
        lastModified: 123,
      });
      const slice = vi.spyOn(alias, "slice");
      const result = await preparePrivateBookUpload(alias, { optimizePhotos });
      expect(result.name).toBe(alias.name);
      expect(result.type).toBe("image/png");
      expect(result.lastModified).toBe(alias.lastModified);
      expect(new Uint8Array(await result.arrayBuffer())).toEqual(
        new Uint8Array(await alias.arrayBuffer()),
      );
      expect(slice).toHaveBeenCalledExactlyOnceWith(0, 16);
      if (optimizePhotos)
        expect(preparePhoto).toHaveBeenCalledWith(result, {
          signal: undefined,
        });
      else expect(preparePhoto).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "rejects spoofed PNG alias even when photo optimization is %s",
    async (optimizePhotos) => {
      const spoof = new File(["%PDF-1.7 spoofed type"], "example.png", {
        type: "image/x-png",
      });
      await expect(
        preparePrivateBookUpload(spoof, { optimizePhotos }),
      ).rejects.toMatchObject({ key: "fileContentMismatch" });
      expect(preparePhoto).not.toHaveBeenCalled();
    },
  );

  it("keeps ordinary PNG generic MIME and the existing photo security failure", async () => {
    const photo = new File([makePageFile()], "opaque.png", { type: "" });
    const denied = new Error("Existing photo validation denied");
    preparePhoto.mockRejectedValueOnce(denied);
    await expect(preparePrivateBookUpload(photo)).rejects.toBe(denied);
    expect(preparePhoto).toHaveBeenCalledOnce();
  });
});
