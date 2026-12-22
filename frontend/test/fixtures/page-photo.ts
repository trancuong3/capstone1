// Single opaque, white 96 × 128 pages. Upload flows inspect the actual
// container before deciding whether a local decode is appropriate.
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAGAAAACACAMAAADDApyIAAAAA1BMVEX///+nxBvIAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAI0lEQVRoge3BgQAAAADDoPlT3+AEVQEAAAAAAAAAAAAAAHQNMIAAAUE0g6oAAAAASUVORK5CYII=";
const WEBP = "UklGRiQAAABXRUJQVlA4TBcAAAAvX8AfAAfQ//73v/9hABLC//1SRP9T/wA=";

export function makePageFile(name = "trang-1.png") {
  const webp = name.endsWith(".webp");
  const bytes = Uint8Array.from(atob(webp ? WEBP : PNG), (ch) =>
    ch.charCodeAt(0),
  );
  return new File([bytes], name, { type: webp ? "image/webp" : "image/png" });
}
