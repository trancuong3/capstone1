import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ForgotPasswordScreen } from "@/components/auth/forgot-password-screen";
import {
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";

describe("ForgotPasswordScreen", () => {
  it("sends one recovery email for simultaneous submissions and allows retry after failure", async () => {
    const service = createAuthServiceFixture();
    const request = Promise.withResolvers<void>();
    service.requestPasswordReset.mockReturnValueOnce(request.promise);
    const user = userEvent.setup();
    render(
      withAuthFixture(<ForgotPasswordScreen scenario="default" />, service),
    );
    const email = screen.getByLabelText<HTMLInputElement>("Email của ba mẹ");
    await user.type(email, "parent@example.com");
    await act(async () => {
      fireEvent.submit(email.form!);
      fireEvent.submit(email.form!);
    });
    expect(service.requestPasswordReset).toHaveBeenCalledTimes(1);
    await act(async () => request.reject(new Error("Temporary error")));
    await user.click(screen.getByRole("button", { name: "Gửi hướng dẫn" }));
    expect(service.requestPasswordReset).toHaveBeenCalledTimes(2);
    expect(
      await screen.findByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeVisible();
  });
  it("uses a non-enumerating recovery confirmation", async () => {
    const user = userEvent.setup();
    const service = createAuthServiceFixture();
    const { container } = render(
      withAuthFixture(<ForgotPasswordScreen scenario="default" />, service),
    );
    await user.type(
      screen.getByLabelText("Email của ba mẹ"),
      "minhanh@example.com",
    );
    await user.click(screen.getByRole("button", { name: "Gửi hướng dẫn" }));
    expect(
      await screen.findByRole("heading", { name: "Kiểm tra email nhé" }),
    ).toBeInTheDocument();
    expect(service.requestPasswordReset).toHaveBeenCalledWith({
      email: "minhanh@example.com",
    });
    expect(
      screen.getByText(/Nếu email này đã được đăng ký/),
    ).toBeInTheDocument();
    expect(screen.queryByText("minhanh@example.com")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Về đăng nhập" })).toHaveAttribute(
      "href",
      "/login",
    );
    expect(
      container.querySelector('a[href^="mailto:"]'),
    ).not.toBeInTheDocument();
  });
  it("renders a safe initial provider error", () => {
    render(
      withAuthFixture(
        <ForgotPasswordScreen scenario="safe-error" />,
        createAuthServiceFixture(),
      ),
    );
    expect(screen.getByRole("alert")).toHaveTextContent("vui lòng thử lại sau");
  });
  it("keeps rejected requests generic and permits retry", async () => {
    const service = createAuthServiceFixture();
    service.requestPasswordReset.mockRejectedValueOnce(
      new Error("Private provider details"),
    );
    const user = userEvent.setup();
    render(
      withAuthFixture(<ForgotPasswordScreen scenario="default" />, service),
    );
    await user.type(
      screen.getByLabelText("Email của ba mẹ"),
      "parent@example.com",
    );
    await user.click(screen.getByRole("button", { name: "Gửi hướng dẫn" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("vui lòng thử lại sau");
    expect(alert).not.toHaveTextContent("Private provider details");
    expect(
      screen.queryByRole("heading", { name: "Kiểm tra email nhé" }),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Gửi hướng dẫn" })).toBeEnabled();
  });
});
