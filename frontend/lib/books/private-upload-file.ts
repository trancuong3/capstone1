import { prepareScanForUpload } from "@/lib/reading/scan-image-upload";

// Mirror the server's upload metadata limits. The server still validates
// file signatures, archives, page counts, pixel budgets and safety evidence.
const IMAGE_LIMIT = 12 * 1024 * 1024;
const DOCUMENT_LIMIT = 50 * 1024 * 1024;
const GENERIC_MIMES = new Set([
  "",
  "application/octet-stream",
  "binary/octet-stream",
]);
const FORMATS = {
  ".jpg": {
    mimes: ["image/jpeg", "image/jpg", "image/pjpeg"],
    photo: true,
    limit: IMAGE_LIMIT,
  },
  ".jpeg": {
    mimes: ["image/jpeg", "image/jpg", "image/pjpeg"],
    photo: true,
    limit: IMAGE_LIMIT,
  },
  ".png": {
    mimes: ["image/png", "image/x-png"],
    photo: true,
    limit: IMAGE_LIMIT,
  },
  ".webp": { mimes: ["image/webp"], photo: true, limit: IMAGE_LIMIT },
  ".bmp": {
    mimes: ["image/bmp", "image/x-ms-bmp", "image/x-bmp"],
    photo: false,
    limit: IMAGE_LIMIT,
  },
  ".tif": {
    mimes: ["image/tiff", "image/x-tiff"],
    photo: false,
    limit: DOCUMENT_LIMIT,
  },
  ".tiff": {
    mimes: ["image/tiff", "image/x-tiff"],
    photo: false,
    limit: DOCUMENT_LIMIT,
  },
  ".pdf": {
    mimes: ["application/pdf", "application/x-pdf"],
    photo: false,
    limit: DOCUMENT_LIMIT,
  },
  ".docx": {
    mimes: [
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    photo: false,
    limit: DOCUMENT_LIMIT,
  },
} satisfies Record<string, { mimes: string[]; photo: boolean; limit: number }>;

export type PrivateUploadErrorKey =
  | "uploadedDocumentEmpty"
  | "imageExceeds12Mb"
  | "documentExceeds50Mb"
  | "legacyDocUnsupported"
  | "macroWordNotPermitted"
  | "unsupportedDocumentOrImageFormat"
  | "fileContentMismatch";

export class PrivateUploadFileError extends Error {
  constructor(readonly key: PrivateUploadErrorKey) {
    super(key);
    this.name = "PrivateUploadFileError";
  }
}

type PreparePrivateUploadOptions = {
  /** New/staged photos may be reduced before applying the server byte limit. */
  optimizePhotos?: boolean;
  signal?: AbortSignal;
};

function metadata(file: File) {
  const dot = file.name.lastIndexOf(".");
  const extension = dot < 0 ? "" : file.name.slice(dot).toLowerCase();
  if (extension === ".doc")
    throw new PrivateUploadFileError("legacyDocUnsupported");
  if (extension === ".docm")
    throw new PrivateUploadFileError("macroWordNotPermitted");
  if (!Object.hasOwn(FORMATS, extension))
    throw new PrivateUploadFileError("unsupportedDocumentOrImageFormat");
  const format = FORMATS[extension as keyof typeof FORMATS];
  const mime = file.type.split(";", 1)[0].trim().toLowerCase();
  if (!GENERIC_MIMES.has(mime) && !format.mimes.includes(mime))
    throw new PrivateUploadFileError("fileContentMismatch");
  return { format, extension, mime };
}

export function assertPrivateUploadMetadata(
  file: File,
  { optimizePhotos = true }: PreparePrivateUploadOptions = {},
) {
  const { format } = metadata(file);
  if (file.size <= 0) throw new PrivateUploadFileError("uploadedDocumentEmpty");
  if ((!optimizePhotos || !format.photo) && file.size > format.limit)
    throw new PrivateUploadFileError(
      format.limit === IMAGE_LIMIT ? "imageExceeds12Mb" : "documentExceeds50Mb",
    );
}

// Some Android/Windows file pickers use this old PNG alias. Normalize only
// the declared .png type, after inspecting a bounded PNG signature + IHDR.
// Preserve all bytes; the existing photo preparation and backend validation
// still reject animated/transparent/malformed sources as before.
async function normalizePngAlias(file: File, signal?: AbortSignal) {
  const { extension, mime } = metadata(file);
  if (extension !== ".png" || mime !== "image/x-png") return file;
  let prefix: ArrayBuffer;
  try {
    prefix = await file.slice(0, 16).arrayBuffer();
  } catch {
    signal?.throwIfAborted();
    throw new PrivateUploadFileError("fileContentMismatch");
  }
  signal?.throwIfAborted();
  if (prefix.byteLength !== 16)
    throw new PrivateUploadFileError("fileContentMismatch");
  const view = new DataView(prefix);
  if (
    view.getUint32(0) !== 0x89504e47 ||
    view.getUint32(4) !== 0x0d0a1a0a ||
    view.getUint32(8) !== 13 ||
    view.getUint32(12) !== 0x49484452
  )
    throw new PrivateUploadFileError("fileContentMismatch");
  return new File([file], file.name, {
    type: "image/png",
    lastModified: file.lastModified,
  });
}

export async function preparePrivateBookUpload(
  file: File,
  { optimizePhotos = true, signal }: PreparePrivateUploadOptions = {},
): Promise<File> {
  signal?.throwIfAborted();
  assertPrivateUploadMetadata(file, { optimizePhotos });
  const normalized = await normalizePngAlias(file, signal);
  const { format } = metadata(normalized);
  // Documents are sent byte-for-byte; no canvas or document conversion client side.
  const prepared =
    optimizePhotos && format.photo
      ? (await prepareScanForUpload(normalized, { signal })).file
      : normalized;
  signal?.throwIfAborted();
  assertPrivateUploadMetadata(prepared, { optimizePhotos: false });
  return prepared;
}
