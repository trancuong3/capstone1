import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LoginForm } from "@/components/auth/login-form";
import { I18nProvider } from "@/components/i18n/i18n-provider";
import { useI18n } from "@/hooks/use-i18n";
import { AuthServiceError } from "@/lib/api/auth-service";
import enMessages from "@/messages/en";
import { viMessages } from "@/messages/vi";
import {
  authSessionFixture,
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";
import type { AuthMockScenario } from "@/types/auth";

const { refreshMock, replaceMock } = vi.hoisted(() => ({
  refreshMock: vi.fn(),
  replaceMock: vi.fn(),
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/login",
  useRouter: () => ({ refresh: refreshMock, replace: replaceMock }),
}));

function renderLoginForm(
  scenario: AuthMockScenario = "default",
  service = createAuthServiceFixture(),
) {
  return render(withAuthFixture(<LoginForm scenario={scenario} />, service));
}
async function fillValidLogin(user: ReturnType<typeof userEvent.setup>) {
  await user.type(
    screen.getByLabelText("Email của ba mẹ"),
    "minhanh@example.com",
  );
  await user.type(screen.getByLabelText("Mật khẩu"), "matkhau123");
}

describe("LoginForm", () => {
  beforeEach(() => {
    refreshMock.mockClear();
    replaceMock.mockClear();
  });

  it("shows field-level validation without submitting an invalid form", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    renderLoginForm("default", service);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    expect(
      await screen.findByText("Mật khẩu cần có ít nhất 8 ký tự."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Mật khẩu")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(service.signIn).not.toHaveBeenCalled();
  });

  it("navigates to the dashboard after a successful service response", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    renderLoginForm("default", service);
    await fillValidLogin(user);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/dashboard"));
    expect(service.signIn).toHaveBeenCalledWith({
      email: "minhanh@example.com",
      password: "matkhau123",
    });
    expect(refreshMock).toHaveBeenCalledOnce();
  });

  it("routes an admin role to the fixed admin destination", async () => {
    const service = createAuthServiceFixture();
    service.getCurrentRole.mockResolvedValue("admin");
    const user = userEvent.setup();
    renderLoginForm("default", service);
    await fillValidLogin(user);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith("/admin/books"),
    );
  });

  it("accepts only one submit while validating and releases the lock on failure", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    const pending = Promise.withResolvers<typeof authSessionFixture>();
    service.signIn.mockReturnValueOnce(pending.promise);
    const { container } = renderLoginForm("default", service);
    await fillValidLogin(user);
    const form = container.querySelector("form")!;
    await act(async () => {
      fireEvent.submit(form);
      fireEvent.submit(form);
    });
    expect(service.signIn).toHaveBeenCalledOnce();
    expect(service.getCurrentRole).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: /Google/ })).toBeDisabled();
    await act(async () => pending.reject(new Error("offline")));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    await waitFor(() => expect(replaceMock).toHaveBeenCalledOnce());
    expect(service.signIn).toHaveBeenCalledTimes(2);
  });

  it("prevents a simultaneous password login while OAuth is pending", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    const oauth = Promise.withResolvers<void>();
    service.signInWithOAuth.mockReturnValueOnce(oauth.promise);
    const { container } = renderLoginForm("default", service);
    await fillValidLogin(user);
    await user.click(screen.getByRole("button", { name: /Google/ }));
    const submit = screen.getByRole("button", { name: "Đăng nhập" });
    expect(submit).toBeDisabled();
    await act(async () => {
      fireEvent.submit(container.querySelector("form")!);
    });
    expect(service.signIn).not.toHaveBeenCalled();
    await act(async () => oauth.reject(new Error("offline")));
    expect(submit).toBeEnabled();
    await user.click(submit);
    await waitFor(() => expect(replaceMock).toHaveBeenCalledOnce());
  });

  it.each([null, "parent"] as const)(
    "ignores a superseded callback role result (%s) once the session changes",
    async (role) => {
      const service = createAuthServiceFixture();
      const lookup = Promise.withResolvers<"parent" | null>();
      service.getCurrentRole.mockReturnValueOnce(lookup.promise);
      const view = render(
        withAuthFixture(
          <LoginForm isAuthCallback scenario="default" />,
          service,
          {
            session: authSessionFixture,
          },
        ),
      );
      await waitFor(() =>
        expect(service.getCurrentRole).toHaveBeenCalledOnce(),
      );
      view.rerender(
        withAuthFixture(
          <LoginForm isAuthCallback scenario="default" />,
          service,
          {
            session: null,
          },
        ),
      );
      await act(async () => lookup.resolve(role));
      expect(replaceMock).not.toHaveBeenCalled();
      expect(refreshMock).not.toHaveBeenCalled();
      expect(service.signOut).not.toHaveBeenCalled();
    },
  );

  it("does not consume a recovery session broadcast to an old signup tab", async () => {
    const service = createAuthServiceFixture();
    render(
      withAuthFixture(
        <LoginForm isAuthCallback scenario="default" />,
        service,
        {
          isPasswordRecovery: true,
          lastEvent: "PASSWORD_RECOVERY",
          session: authSessionFixture,
        },
      ),
    );
    await act(async () => {});
    expect(service.getCurrentRole).not.toHaveBeenCalled();
    expect(service.signOut).not.toHaveBeenCalled();
    expect(replaceMock).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Đăng nhập" })).toBeEnabled();
  });

  it("completes a verified signup callback using the profile role", async () => {
    const service = createAuthServiceFixture();
    render(
      withAuthFixture(
        <LoginForm isAuthCallback scenario="default" />,
        service,
        { lastEvent: "SIGNED_IN", session: authSessionFixture },
      ),
    );
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/dashboard"));
    expect(service.getCurrentRole).toHaveBeenCalledOnce();
    expect(service.signIn).not.toHaveBeenCalled();
    expect(refreshMock).toHaveBeenCalledOnce();
  });

  it("fails closed when a signup callback has no valid profile role", async () => {
    const service = createAuthServiceFixture();
    service.getCurrentRole.mockResolvedValue(null);
    render(
      withAuthFixture(
        <LoginForm isAuthCallback scenario="default" />,
        service,
        { lastEvent: "SIGNED_IN", session: authSessionFixture },
      ),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Có lỗi xảy ra. Ba mẹ vui lòng thử lại sau.",
    );
    expect(service.signOut).toHaveBeenCalledOnce();
    expect(screen.getByRole("button", { name: "Đăng nhập" })).toBeEnabled();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it.each(["password", "signup"] as const)(
    "explains a disabled profile after verified %s without redirecting",
    async (flow) => {
      const service = createAuthServiceFixture();
      service.getCurrentRole.mockRejectedValue(
        new AuthServiceError("inactive-profile", "Private provider details"),
      );
      if (flow === "signup") {
        render(
          withAuthFixture(
            <LoginForm isAuthCallback scenario="default" />,
            service,
            { session: authSessionFixture },
          ),
        );
      } else {
        const user = userEvent.setup();
        renderLoginForm("default", service);
        await fillValidLogin(user);
        await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
      }
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Tài khoản ViRead này đang bị khóa");
      expect(alert).toHaveTextContent("liên hệ quản trị viên");
      expect(alert).not.toHaveTextContent("Private provider details");
      expect(replaceMock).not.toHaveBeenCalled();
    },
  );

  it("fails closed and signs out when role lookup fails", async () => {
    const service = createAuthServiceFixture();
    service.getCurrentRole.mockRejectedValue(
      new AuthServiceError("unexpected", "Sensitive provider details"),
    );
    const user = userEvent.setup();
    renderLoginForm("default", service);
    await fillValidLogin(user);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Có lỗi xảy ra. Ba mẹ vui lòng thử lại sau.",
    );
    expect(alert).not.toHaveTextContent("Sensitive provider details");
    expect(service.signOut).toHaveBeenCalledOnce();
    expect(replaceMock).not.toHaveBeenCalled();
  });

  it.each(["google", "facebook"] as const)(
    "starts social sign-in with %s",
    async (provider) => {
      const service = createAuthServiceFixture();
      const user = userEvent.setup();
      renderLoginForm("default", service);

      await user.click(
        screen.getByRole("button", {
          name: `Tiếp tục với ${provider === "google" ? "Google" : "Facebook"}`,
        }),
      );

      await waitFor(() =>
        expect(service.signInWithOAuth).toHaveBeenCalledWith(provider),
      );
    },
  );

  it("explains why Facebook sign-in is blocked when email is missing", () => {
    render(
      withAuthFixture(
        <LoginForm scenario="default" oauthError="email_required" />,
        createAuthServiceFixture(),
      ),
    );

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Facebook không cung cấp email",
    );
  });

  it("renders the safe invalid-credentials message", () => {
    renderLoginForm("invalid-credentials");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Email hoặc mật khẩu chưa đúng",
    );
  });

  it("links the registration action to /register", () => {
    renderLoginForm();
    expect(screen.getByRole("link", { name: /Đăng ký/ })).toHaveAttribute(
      "href",
      "/register",
    );
  });

  it("returns to a safe parent deep link after email/password login and signup callback", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    render(
      withAuthFixture(
        <LoginForm nextPath="/books/book-1?tab=preview" scenario="default" />,
        service,
      ),
    );
    await fillValidLogin(user);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith("/books/book-1?tab=preview"),
    );

    replaceMock.mockClear();
    render(
      withAuthFixture(
        <LoginForm
          isAuthCallback
          nextPath="/reading/session-9?childId=c1"
          scenario="default"
        />,
        service,
        { lastEvent: "SIGNED_IN", session: authSessionFixture },
      ),
    );
    await waitFor(() =>
      expect(replaceMock).toHaveBeenCalledWith("/reading/session-9?childId=c1"),
    );
  });

  it("blocks open redirects and cross-role next targets after login", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    render(
      withAuthFixture(
        <LoginForm nextPath="//evil.example/steal" scenario="default" />,
        service,
      ),
    );
    await fillValidLogin(user);
    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/dashboard"));

    replaceMock.mockClear();
    const { unmount } = render(
      withAuthFixture(
        <LoginForm nextPath="/admin/parents" scenario="default" />,
        service,
      ),
    );
    const emailInputs = screen.getAllByLabelText("Email của ba mẹ");
    const passwordInputs = screen.getAllByLabelText("Mật khẩu");
    const submitButtons = screen.getAllByRole("button", { name: "Đăng nhập" });
    await user.type(emailInputs[1]!, "minhanh@example.com");
    await user.type(passwordInputs[1]!, "matkhau123");
    await user.click(submitButtons[1]!);
    await waitFor(() => expect(replaceMock).toHaveBeenCalledWith("/dashboard"));
    unmount();
  });

  it("persists safe next path in cookie before OAuth and clears it on OAuth failure", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    render(
      withAuthFixture(
        <LoginForm nextPath="/books/book-2?page=3" scenario="default" />,
        service,
      ),
    );

    await user.click(
      screen.getByRole("button", { name: "Tiếp tục với Google" }),
    );
    await waitFor(() =>
      expect(service.signInWithOAuth).toHaveBeenCalledWith("google"),
    );
    expect(document.cookie).toContain(
      "viread_auth_next=%2Fbooks%2Fbook-2%3Fpage%3D3",
    );

    service.signInWithOAuth.mockRejectedValueOnce(new Error("oauth error"));
    await user.click(
      screen.getByRole("button", { name: "Tiếp tục với Facebook" }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Không thể bắt đầu đăng nhập lúc này. Ba mẹ vui lòng thử lại sau.",
    );
    expect(document.cookie).not.toContain("viread_auth_next=");
  });

  it("immediately re-translates active validation errors when locale switches from VI to EN", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();

    function LocaleSwitchButton() {
      const { setLocale } = useI18n();
      return (
        <button onClick={() => void setLocale("en")} type="button">
          Switch to EN
        </button>
      );
    }

    render(
      <I18nProvider
        initialLocale="vi"
        initialMessages={viMessages}
        loadMessages={async (locale) =>
          locale === "en" ? enMessages : viMessages
        }
      >
        <LocaleSwitchButton />
        {withAuthFixture(<LoginForm scenario="default" />, service)}
      </I18nProvider>,
    );

    await user.click(screen.getByRole("button", { name: "Đăng nhập" }));
    expect(
      await screen.findByText("Ba mẹ vui lòng nhập email."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Mật khẩu cần có ít nhất 8 ký tự."),
    ).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Switch to EN" }));

    expect(
      await screen.findByText("Please enter your email."),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Password must be at least 8 characters."),
    ).toBeInTheDocument();
    expect(refreshMock).toHaveBeenCalledOnce();
  });
});
