import { afterEach, expect, it, vi } from "vitest";

import { publishBottomBarHeight } from "@/components/layout/bottom-bar-height";

afterEach(() => {
  vi.unstubAllGlobals();
});

it("reserves the tallest visible fixed bar across responsive changes and unmounts", () => {
  const callbacks = new Map<Element, () => void>();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private update: () => void) {}
      observe(element: Element) {
        callbacks.set(element, this.update);
      }
      disconnect() {
        for (const [element, fn] of callbacks) {
          if (fn === this.update) callbacks.delete(element);
        }
      }
    },
  );

  const height = () =>
    document.documentElement.style.getPropertyValue(
      "--viread-mobile-nav-height",
    );
  const bar = (pixels: number) => {
    const el = document.createElement("div");
    el.style.position = "fixed";
    Object.defineProperty(el, "offsetHeight", { get: () => pixels });
    const detach = publishBottomBarHeight(el);
    return {
      resize(value: number, position = "fixed") {
        pixels = value;
        el.style.position = position;
        callbacks.get(el)!();
      },
      detach,
    };
  };

  const action = bar(75);
  const nav = bar(0);
  try {
    expect(height()).toBe("75px");
    action.resize(91);
    expect(height()).toBe("91px");
    nav.resize(66);
    expect(height()).toBe("91px");
    action.resize(48, "static");
    expect(height()).toBe("66px");
    action.detach?.();
    expect(height()).toBe("66px");
    nav.resize(0);
    expect(height()).toBe("");
    nav.resize(82);
    expect(height()).toBe("82px");
  } finally {
    action.detach?.();
    nav.detach?.();
  }
  expect(height()).toBe("");
  expect(callbacks.size).toBe(0);
});
