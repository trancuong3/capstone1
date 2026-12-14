// The assistant lives outside the page. Report the actual bar height, including
// wrapped labels and the device inset, only while the actions are fixed.
export function observeReadingActions(bar: HTMLDivElement | null) {
  if (!bar) return;
  const view = bar.ownerDocument.defaultView;
  if (!view) return;
  const root = bar.ownerDocument.documentElement.style;
  const reset = () => {
    bar.removeAttribute("data-fixed-reading-actions");
    root.removeProperty("--viread-mobile-action-height");
    root.removeProperty("--viread-reading-action-center");
  };
  const measure = () => {
    const style = view.getComputedStyle(bar);
    if (style.position !== "fixed" || !bar.offsetHeight) {
      reset();
      return;
    }
    bar.setAttribute("data-fixed-reading-actions", "");
    const height = bar.offsetHeight;
    const center =
      (height +
        parseFloat(style.paddingBottom) -
        parseFloat(style.paddingTop)) /
      2;
    root.setProperty("--viread-mobile-action-height", `${height}px`);
    root.setProperty("--viread-reading-action-center", `${center}px`);
  };
  const observer =
    typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  observer?.observe(bar, { box: "border-box" });
  view.addEventListener("resize", measure);
  measure();
  return () => {
    observer?.disconnect();
    view.removeEventListener("resize", measure);
    reset();
  };
}
