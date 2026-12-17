import { findPaperLines } from "./paper-lines";

self.onmessage = (e: MessageEvent<ImageData>) => {
  try {
    self.postMessage({ layout: findPaperLines(e.data) });
  } catch {
    self.postMessage({ layout: null });
  }
};
