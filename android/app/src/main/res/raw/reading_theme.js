// Called by AndroidReadingTheme with the exact HTTPS origin and the packaged CSS.
// The stylesheet follows Next.js client navigation without observing or rewriting the app DOM.
(function installReadingTheme(origin, css) {
  if (window !== window.top || location.origin !== origin) return;
  const installed = Symbol.for("vn.viread.android.readingStyle");
  if (document[installed]) return;

  // A constructed sheet leaves React's <html> and <head> untouched during hydration.
  if ("adoptedStyleSheets" in document && "replaceSync" in CSSStyleSheet.prototype) {
    try {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(css);
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
      document[installed] = true;
      return;
    } catch (unsupported) {
      // A few older WebView versions expose a read-only adoptedStyleSheets property.
    }
  }

  function insertStyle() {
    if (document[installed] || !document.head) return;
    const style = document.createElement("style");
    style.textContent = css;
    document.head.appendChild(style);
    document[installed] = true;
  }
  if (document.head) insertStyle();
  else document.addEventListener("DOMContentLoaded", insertStyle, { once: true });
})
