import type { ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AdminLoginScreen } from "@/components/admin/admin-login-screen";
import { ForgotPasswordForm } from "@/components/auth/forgot-password-form";
import { LoginForm } from "@/components/auth/login-form";
import { RegisterForm } from "@/components/auth/register-form";
import { ResetPasswordForm } from "@/components/auth/reset-password-form";
import {
  createAdminServiceFixture,
  withAdminFixture,
} from "@/test/fixtures/admin-service-fixture";
import {
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";

vi.mock("next/navigation", () => ({
  usePathname: () => "/login",
  useRouter: () => ({ refresh: vi.fn(), replace: vi.fn(), push: vi.fn() }),
}));

const scenarios: [string, () => ReactNode][] = [
  [
    "admin login",
    () =>
      withAdminFixture(
        <AdminLoginScreen scenario="default" />,
        createAdminServiceFixture(),
      ),
  ],
  [
    "parent login",
    () =>
      withAuthFixture(
        <LoginForm scenario="default" />,
        createAuthServiceFixture(),
      ),
  ],
  [
    "register",
    () =>
      withAuthFixture(
        <RegisterForm
          scenario="default"
          onEmailConfirmationRequired={vi.fn()}
        />,
        createAuthServiceFixture(),
      ),
  ],
  [
    "forgot password",
    () =>
      withAuthFixture(
        <ForgotPasswordForm hasInitialError={false} onSubmitted={vi.fn()} />,
        createAuthServiceFixture(),
      ),
  ],
  [
    "reset password",
    () =>
      withAuthFixture(
        <ResetPasswordForm
          scenario="default"
          onRecoveryFailure={vi.fn()}
          onSuccess={vi.fn()}
        />,
        createAuthServiceFixture(),
      ),
  ],
];

describe("native authentication forms before hydration", () => {
  it.each(scenarios)(
    "%s blocks native credential serialization and defaults to a discard-only POST",
    (_label, component) => {
      const wrapper = document.createElement("div");
      wrapper.innerHTML = renderToString(component());
      const form = wrapper.querySelector("form");
      expect(form).not.toBeNull();
      const inputs = [
        ...form!.querySelectorAll<HTMLInputElement>("input[name]"),
      ];
      expect(inputs.length).toBeGreaterThan(0);
      for (const input of inputs) input.value = "synthetic-fixture-value";
      expect(form!.method).toBe("post");
      expect(form!.getAttribute("action")).toBe("/api/auth/unhydrated");
      expect(inputs.every((input) => input.disabled)).toBe(true);
      expect(
        form!.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled,
      ).toBe(true);
      expect([...new FormData(form!).keys()]).toEqual([]);
    },
  );
});
