// The assistant lives outside the app shell. A hidden nav and the reading
// actions can be mounted together, especially at a responsive breakpoint.
const barsByDocument = new WeakMap<Document, Set<HTMLElement>>();

export function publishBottomBarHeight(bar: HTMLElement | null) {
  if (!bar) return;
  const doc = bar.ownerDocument;
  const bars = barsByDocument.get(doc) ?? new Set<HTMLElement>();
  barsByDocument.set(doc, bars);
  bars.add(bar);
  const update = () => {
    let height = 0;
    for (const element of bars) {
      if (getComputedStyle(element).position === "fixed") {
        height = Math.max(height, element.offsetHeight);
      }
    }
    const style = doc.documentElement.style;
    if (height) style.setProperty("--viread-mobile-nav-height", `${height}px`);
    else style.removeProperty("--viread-mobile-nav-height");
  };
  const observer =
    typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
  if (observer) observer.observe(bar, { box: "border-box" });
  else doc.defaultView?.addEventListener("resize", update);
  update();
  return () => {
    observer?.disconnect();
    if (!observer) doc.defaultView?.removeEventListener("resize", update);
    bars.delete(bar);
    update();
  };
}
