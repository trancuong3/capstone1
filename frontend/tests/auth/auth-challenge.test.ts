import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  getAuthCaptchaToken,
  passwordCaptchaOptions,
} from "@/lib/supabase/auth-challenge";

type Widget = NonNullable<typeof window.turnstile>;
let options: Parameters<Widget["render"]>[1];
const remove = vi.fn();
const render = vi.fn<Widget["render"]>((_, config) => {
  options = config;
  return "fixture-widget";
});

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "fixture-site-key");
  window.turnstile = { render, remove };
  // jsdom không triển khai phương thức modal của trình duyệt.
  Object.assign(HTMLDialogElement.prototype, {
    showModal(this: HTMLDialogElement) {
      this.open = true;
    },
    close(this: HTMLDialogElement) {
      this.open = false;
    },
  });
});

afterEach(() => {
  Reflect.deleteProperty(HTMLDialogElement.prototype, "showModal");
  Reflect.deleteProperty(HTMLDialogElement.prototype, "close");
  delete window.turnstile;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("Turnstile trước khi gọi Supabase Auth", () => {
  it("không nạp widget khi chưa cấu hình site key", async () => {
    vi.stubEnv("NEXT_PUBLIC_TURNSTILE_SITE_KEY", "");
    await expect(getAuthCaptchaToken()).resolves.toBeUndefined();
    expect(render).not.toHaveBeenCalled();
  });

  it("lấy token mới cho từng thao tác và dọn widget", async () => {
    for (const token of ["first", "second"]) {
      const result = getAuthCaptchaToken();
      await Promise.resolve();
      expect(options.sitekey).toBe("fixture-site-key");
      options.callback(token);
      await expect(result).resolves.toBe(token);
    }
    expect(remove).toHaveBeenCalledTimes(2);
    expect(document.querySelector("dialog")).toBeNull();
  });

  it("truyền token cho đăng nhập mật khẩu và không chia sẻ giữa hai yêu cầu", async () => {
    const result = passwordCaptchaOptions();
    await expect(passwordCaptchaOptions()).rejects.toThrow(
      "Challenge in progress",
    );
    options.callback("login-proof");
    await expect(result).resolves.toEqual({
      options: { captchaToken: "login-proof" },
    });
  });

  it.each(["expired-callback", "error-callback", "timeout-callback"] as const)(
    "từ chối %s và cho phép mở lại",
    async (event) => {
      const result = getAuthCaptchaToken();
      await Promise.resolve();
      options[event]();
      await expect(result).rejects.toThrow("Challenge incomplete");
      const retry = getAuthCaptchaToken();
      await Promise.resolve();
      document
        .querySelector("dialog button")
        ?.dispatchEvent(new MouseEvent("click"));
      await expect(retry).rejects.toThrow("Challenge incomplete");
      expect(remove).toHaveBeenCalledTimes(2);
    },
  );
});
