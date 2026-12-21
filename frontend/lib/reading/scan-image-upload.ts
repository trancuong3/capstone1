import {
  preprocessScanImage,
  type PreprocessScanImageOptions,
  type PreprocessScanImageResult,
} from "./scan-image-preprocess";

export type PhotoJob = {
  file: File;
  options: Omit<PreprocessScanImageOptions, "signal">;
};

// Keep the metadata-only fast path on the page. Only a file that would
// otherwise need a large decode or redraw is handed to a worker.
export function prepareScanForUpload(
  file: File,
  options: PreprocessScanImageOptions = {},
): Promise<PreprocessScanImageResult> {
  return preprocessScanImage(file, options, () =>
    renderInBackground(file, options),
  );
}

async function renderInBackground(
  file: File,
  { signal, ...settings }: PreprocessScanImageOptions,
) {
  if (
    typeof Worker !== "function" ||
    typeof OffscreenCanvas !== "function" ||
    typeof createImageBitmap !== "function" ||
    navigator.onLine === false
  )
    return null;
  return new Promise<PreprocessScanImageResult | null>((resolve) => {
    let worker: Worker | undefined;
    let started = false;
    let finished = false;
    // The worker chunk may be unavailable on a weak connection. A blocked
    // load should never hold up local processing for the full decode timeout.
    let timer = setTimeout(fallback, 650);
    function finish(value: PreprocessScanImageResult | null) {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", fallback);
      worker?.terminate();
      resolve(value);
    }
    function fallback() {
      finish(null);
    }
    signal?.addEventListener("abort", fallback, { once: true });
    try {
      worker = new Worker(new URL("./scan-image.worker.ts", import.meta.url), {
        type: "module",
        name: "prepare-book-photo",
      });
      worker.onmessage = ({
        data,
      }: MessageEvent<"ready" | PreprocessScanImageResult | null>) => {
        if (finished) return;
        if (data === "ready") {
          if (started) return;
          started = true;
          clearTimeout(timer);
          timer = setTimeout(fallback, 8000);
          try {
            worker?.postMessage({
              file,
              options: settings,
            } satisfies PhotoJob);
          } catch {
            fallback();
          }
          return;
        }
        finish(
          started && data?.file instanceof File && data.file.size > 0
            ? data
            : null,
        );
      };
      worker.onmessageerror = fallback;
      worker.onerror = (event) => {
        event.preventDefault();
        fallback();
      };
    } catch {
      fallback();
    }
  });
}
