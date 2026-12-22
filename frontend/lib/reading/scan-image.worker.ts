import {
  preprocessScanImage,
  UnsafeScanSourceError,
} from "./scan-image-preprocess";
import type { PhotoJob } from "./scan-image-upload";

// One picture per worker. A missing worker-side API must fall back on the
// page rather than return the original photo with unverified metadata.
self.onmessage = async ({ data }: MessageEvent<PhotoJob>) => {
  try {
    const result = await preprocessScanImage(data.file, data.options);
    self.postMessage(result);
  } catch (error) {
    self.postMessage(
      error instanceof UnsafeScanSourceError ? "unsafe-source" : null,
    );
  }
};
self.postMessage(
  typeof createImageBitmap === "function" &&
    typeof OffscreenCanvas === "function" &&
    typeof OffscreenCanvas.prototype.convertToBlob === "function"
    ? "ready"
    : null,
);
