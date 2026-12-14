import { translateRuntime } from "@/lib/i18n/runtime";

interface Turnstile {
  render(
    container: HTMLElement,
    options: {
      sitekey: string;
      callback: (token: string) => void;
      "expired-callback": () => void;
      "error-callback": () => void;
      "timeout-callback": () => void;
    },
  ): string;
  remove(id: string): void;
}

declare global {
  interface Window {
    turnstile?: Turnstile;
  }
}

let loading: Promise<Turnstile> | undefined;

function loadWidget(): Promise<Turnstile> {
  if (window.turnstile) return Promise.resolve(window.turnstile);
  if (!loading) {
    loading = new Promise<Turnstile>((resolve, reject) => {
      const script = document.createElement("script");
      const fail = () => {
        window.clearTimeout(timer);
        script.remove();
        reject(new Error("Challenge unavailable"));
      };
      const timer = window.setTimeout(fail, 15000);
      script.async = true;
      script.src =
        "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      script.onerror = fail;
      script.onload = () => {
        if (!window.turnstile) return fail();
        window.clearTimeout(timer);
        resolve(window.turnstile);
      };
      document.head.append(script);
    }).catch((error: unknown) => {
      loading = undefined;
      throw error;
    });
  }
  return loading;
}

let pending = false;

/** Mỗi thao tác Auth lấy token mới. Supabase giữ secret và xác minh token ở phía máy chủ. */
export async function getAuthCaptchaToken(): Promise<string | undefined> {
  const sitekey = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY?.trim();
  // Khi cấu hình Turnstile, mỗi lần gửi phải hoàn thành thử thách của chính nó. Cờ pending
  // ngăn hai biểu mẫu dùng chung một hộp xác minh.
  if (!sitekey) return undefined;
  if (pending) throw new Error("Challenge in progress");
  pending = true;
  const dialog = document.createElement("dialog");
  const container = document.createElement("div");
  const cancel = document.createElement("button");
  const title = document.createElement("h2");
  title.textContent = translateRuntime("auth.securityEyebrow");
  dialog.setAttribute("aria-label", title.textContent);
  dialog.className =
    "m-auto max-w-full rounded-card bg-white p-4 text-ink backdrop:bg-black/40";
  container.setAttribute("role", "status");
  container.textContent = translateRuntime("common.states.loading");
  cancel.type = "button";
  cancel.className = "mt-3 min-h-11 px-3 text-primary";
  cancel.textContent = translateRuntime("common.actions.cancel");
  dialog.append(title, container, cancel);

  let widget: string | undefined;
  let cancelChallenge: () => void = () => {};
  let deadline: number | undefined;
  try {
    document.body.append(dialog);
    dialog.showModal();
    return await new Promise<string>((resolve, reject) => {
      const fail = () => reject(new Error("Challenge incomplete"));
      cancelChallenge = fail;
      cancel.onclick = fail;
      dialog.oncancel = fail;
      // Rời trang hoặc quay lại trong lúc xác minh phải kết thúc lần chờ hiện tại. Khối dọn dẹp
      // phía dưới bỏ hộp thoại và bộ lắng nghe.
      window.addEventListener("pagehide", fail);
      window.addEventListener("popstate", fail);
      deadline = window.setTimeout(fail, 300000);
      void loadWidget()
        .then((api) => {
          if (!dialog.open) return;
          container.replaceChildren();
          widget = api.render(container, {
            sitekey,
            callback: (token) => (token ? resolve(token) : fail()),
            "expired-callback": fail,
            "timeout-callback": fail,
            "error-callback": fail,
          });
        })
        .catch(fail);
    });
  } finally {
    // Hủy widget sau từng lần gửi, kể cả hủy hộp thoại hoặc quay lại trang trước.
    pending = false;
    window.clearTimeout(deadline);
    window.removeEventListener("pagehide", cancelChallenge);
    window.removeEventListener("popstate", cancelChallenge);
    try {
      if (widget !== undefined) window.turnstile?.remove(widget);
    } finally {
      if (dialog.open) dialog.close();
      dialog.remove();
    }
  }
}

/** Giữ nguyên hợp đồng SDK của đăng nhập mật khẩu khi widget chưa được cấu hình. */
export async function passwordCaptchaOptions() {
  const captchaToken = await getAuthCaptchaToken();
  return captchaToken ? { options: { captchaToken } } : {};
}
