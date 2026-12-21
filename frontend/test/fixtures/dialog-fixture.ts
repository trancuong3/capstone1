import { onTestFinished, vi } from "vitest";

// jsdom lacks the native methods. Restore the original descriptors even
// when the test fails, including on versions that add dialog support.
export function installDialogFixture() {
  const prototype = HTMLDialogElement.prototype;
  for (const method of ["showModal", "close"] as const) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, method);
    onTestFinished(() => {
      if (descriptor) Object.defineProperty(prototype, method, descriptor);
      else Reflect.deleteProperty(prototype, method);
    });
    prototype[method] = vi.fn(function (this: HTMLDialogElement) {
      this.open = method === "showModal";
    });
  }
}
