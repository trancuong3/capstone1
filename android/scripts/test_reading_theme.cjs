// Run using node --test android/scripts/test_reading_theme.cjs. No browser or npm install required.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const raw = path.resolve(__dirname, "../app/src/main/res/raw");
const install = fs.readFileSync(path.join(raw, "reading_theme.js"), "utf8");
const css = fs.readFileSync(path.join(raw, "reading_styles.css"), "utf8");
const origin = "https://viread-frontend.vercel.app";
const script = new vm.Script(install + "(" + JSON.stringify(origin) + ", css);");

function browser({ top = true, site = origin, legacy = false, noHead = false } = {}) {
  const window = {};
  window.top = top ? window : {};
  const styles = [];
  const head = { appendChild: (style) => styles.push(style.textContent) };
  const events = new Map();
  const document = {
    head: noHead ? null : head,
    addEventListener: (type, cb) => events.set(type, cb),
    createElement: (tag) => {
      assert.equal(tag, "style");
      return {};
    },
  };
  class CSSStyleSheet {
    replaceSync(text) { this.text = text; }
  }
  if (!legacy) document.adoptedStyleSheets = [{ text: "base" }];
  const context = vm.createContext({ window, document, location: { origin: site }, CSSStyleSheet, css });
  return {
    run() { script.runInContext(context); },
    ready() {
      document.head = head;
      events.get("DOMContentLoaded")?.();
    },
    document,
    styles,
  };
}

test("only the configured top-level HTTPS document receives the theme", () => {
  for (const options of [{ top: false }, { site: origin + ".example.net" },
    { site: origin.replace("https:", "http:") }, { site: "null" }, { site: origin + ":8443" }]) {
    const page = browser(options);
    page.run();
    page.ready();
    assert.equal(page.document.adoptedStyleSheets.length, 1);
    assert.equal(page.styles.length, 0);
  }
});

test("document-start installation is idempotent and preserves existing styles", () => {
  const page = browser({ noHead: true });
  page.run();
  page.run();
  page.ready();
  const sheets = page.document.adoptedStyleSheets;
  assert.equal(sheets.length, 2);
  assert.equal(sheets[0].text, "base");
  assert.equal(sheets[1].text, css);
  assert.equal(page.styles.length, 0);
});

test("older WebView waits for a head, then appends a single style element", () => {
  for (const noHead of [true, false]) {
    const page = browser({ legacy: true, noHead });
    page.run();
    if (noHead) assert.equal(page.styles.length, 0);
    page.ready();
    page.run();
    assert.deepEqual(page.styles, [css]);
  }
});

test("fallback handles an implementation that rejects adopted sheets", () => {
  const page = browser();
  Object.defineProperty(page.document, "adoptedStyleSheets", {
    get() { return []; },
    set() { throw new TypeError("read only"); },
  });
  page.run();
  page.run();
  assert.deepEqual(page.styles, [css]);
});

test("the packaged sheet has one illustration and no remote imports", () => {
  assert.equal(css.match(/__OWL_WEBP__/g)?.length, 1);
  assert.doesNotMatch(css, /@import|url\(\s*["']?(?!data:)[a-z]+:/i);
  assert.match(css, /prefers-reduced-motion: reduce/);
  assert.match(css, /forced-colors: active/);
});
