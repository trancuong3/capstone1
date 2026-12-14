import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ResetPasswordScreen } from "@/components/auth/reset-password-screen";
import { AuthServiceError } from "@/lib/api/auth-service";
import {
  authSessionFixture,
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";
import type { AuthMockScenario } from "@/types/auth";

function renderResetScreen(
  scenario: AuthMockScenario = "default",
  service = createAuthServiceFixture(),
) {
  return render(
    withAuthFixture(<ResetPasswordScreen scenario={scenario} />, service, {
      isPasswordRecovery: true,
      lastEvent: "PASSWORD_RECOVERY",
      session: authSessionFixture,
    }),
  );
}
async function fillValidReset(user: ReturnType<typeof userEvent.setup>) {
  await user.type(screen.getByLabelText("Mật khẩu mới"), "matkhau123");
  await user.type(screen.getByLabelText("Nhập lại mật khẩu mới"), "matkhau123");
}

describe("ResetPasswordScreen", () => {
  it("submits a new password only once even before a pending render disables the button", async () => {
    const service = createAuthServiceFixture();
    const request = Promise.withResolvers<void>();
    service.resetPassword.mockReturnValue(request.promise);
    const user = userEvent.setup();
    renderResetScreen("default", service);
    await fillValidReset(user);
    const password = screen.getByLabelText<HTMLInputElement>("Mật khẩu mới");
    await act(async () => {
      fireEvent.submit(password.form!);
      fireEvent.submit(password.form!);
    });
    expect(service.resetPassword).toHaveBeenCalledTimes(1);
    await act(async () => request.resolve());
    expect(
      await screen.findByRole("heading", { name: "Đã đổi mật khẩu" }),
    ).toBeVisible();
  });

  it("reveals and re-masks just the selected password without submitting", async () => {
    const service = createAuthServiceFixture();
    const user = userEvent.setup();
    renderResetScreen("default", service);
    await fillValidReset(user);
    const first = screen.getByLabelText("Mật khẩu mới");
    const confirm = screen.getByLabelText("Nhập lại mật khẩu mới");
    const toggles = screen.getAllByRole("button", { name: "Hiện mật khẩu" });
    expect(toggles[1]).toHaveAttribute("aria-controls", confirm.id);
    expect(toggles[1]).toHaveAccessibleDescription("Nhập lại mật khẩu mới");
    await user.click(toggles[1]);
    expect(first).toHaveAttribute("type", "password");
    expect(confirm).toHaveAttribute("type", "text");
    await user.click(screen.getByRole("button", { name: "Ẩn mật khẩu" }));
    expect(confirm).toHaveAttribute("type", "password");
    expect(confirm).toHaveValue("matkhau123");
    expect(service.resetPassword).not.toHaveBeenCalled();
  });
  it.each([
    ["invalid-token", "Liên kết không hợp lệ"],
    ["expired-token", "Liên kết đã hết hạn"],
  ] as const)("renders the %s recovery state", (scenario, heading) => {
    renderResetScreen(scenario);
    expect(screen.getByRole("heading", { name: heading })).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(
      "không thể được sử dụng",
    );
  });

  it("validates password confirmation at the matching field", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    renderResetScreen("default", service);
    await user.type(screen.getByLabelText("Mật khẩu mới"), "matkhau123");
    await user.type(
      screen.getByLabelText("Nhập lại mật khẩu mới"),
      "khacmatkhau",
    );
    await user.click(screen.getByRole("button", { name: "Lưu mật khẩu mới" }));
    expect(
      await screen.findByText("Hai mật khẩu chưa khớp."),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Nhập lại mật khẩu mới")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(service.resetPassword).not.toHaveBeenCalled();
  });

  it("moves to success after a valid recovery service response", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    renderResetScreen("default", service);
    await fillValidReset(user);
    await user.click(screen.getByRole("button", { name: "Lưu mật khẩu mới" }));
    expect(
      await screen.findByRole("heading", { name: "Đã đổi mật khẩu" }),
    ).toBeInTheDocument();
    expect(service.resetPassword).toHaveBeenCalledWith({
      newPassword: "matkhau123",
    });
    expect(
      within(screen.getByRole("main")).getByRole("link", { name: /Đăng nhập/ }),
    ).toHaveAttribute("href", "/login");
  });

  it.each([
    ["invalid-recovery-context", "Liên kết không hợp lệ"],
    ["expired-recovery-context", "Liên kết đã hết hạn"],
  ] as const)(
    "maps a live %s failure to the recovery screen",
    async (reason, heading) => {
      const service = createAuthServiceFixture();
      service.resetPassword.mockRejectedValue(
        new AuthServiceError(reason, "Sensitive provider details"),
      );
      const user = userEvent.setup();
      renderResetScreen("default", service);
      await fillValidReset(user);
      await user.click(
        screen.getByRole("button", { name: "Lưu mật khẩu mới" }),
      );
      expect(
        await screen.findByRole("heading", { name: heading }),
      ).toBeInTheDocument();
      expect(
        screen.queryByText("Sensitive provider details"),
      ).not.toBeInTheDocument();
    },
  );

  it.each([
    [null, "Liên kết không hợp lệ"],
    ["expired-recovery-context", "Liên kết đã hết hạn"],
  ] as const)(
    "maps initialization state %s before rendering the form",
    (initializationFailure, heading) => {
      const service = createAuthServiceFixture();
      render(
        withAuthFixture(<ResetPasswordScreen scenario="default" />, service, {
          initializationFailure,
          isPasswordRecovery: false,
          lastEvent: "INITIAL_SESSION",
          session: null,
          status: initializationFailure ? "error" : "ready",
        }),
      );
      expect(
        screen.getByRole("heading", { name: heading }),
      ).toBeInTheDocument();
      expect(
        screen.queryByRole("button", { name: "Lưu mật khẩu mới" }),
      ).not.toBeInTheDocument();
      expect(service.resetPassword).not.toHaveBeenCalled();
    },
  );
});
