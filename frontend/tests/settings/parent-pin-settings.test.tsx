import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AppShell } from "@/components/layout/app-shell";
import { ParentPinSettingsButton } from "@/components/security/parent-pin-modal";
import {
  authSessionFixture,
  createAuthServiceFixture,
  withAuthFixture,
} from "@/test/fixtures/auth-service-fixture";

const service = vi.hoisted(() => ({
  getPinStatus: vi.fn(),
  deletePin: vi.fn(),
  upsertPin: vi.fn(),
}));
const push = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api/family-pedagogy-service", () => ({
  createFamilyPedagogyService: () => service,
}));
vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ push }),
}));
vi.mock("@/hooks/use-profile-service", () => ({
  useProfileService: () => ({ get: async () => null }),
}));

function renderSettings() {
  render(
    withAuthFixture(
      <AppShell>
        <ParentPinSettingsButton />
      </AppShell>,
      createAuthServiceFixture(),
      { session: authSessionFixture },
    ),
  );
  return screen.getByRole("button", { name: "Cập nhật PIN Khóa góc bé" });
}

describe("Parent PIN settings", () => {
  beforeEach(() => {
    sessionStorage.clear();
    vi.clearAllMocks();
    service.getPinStatus.mockResolvedValue({
      has_pin: true,
      child_mode_default: true,
    });
  });

  it("requires the current PIN for removal and clears the remembered lock state", async () => {
    const user = userEvent.setup();
    await user.click(renderSettings());
    const remove = await screen.findByRole("button", { name: "Gỡ PIN" });
    await user.click(remove);
    expect(service.deletePin).not.toHaveBeenCalled();
    expect(screen.getByTestId("parent-pin-error")).toBeVisible();
    await user.type(screen.getByTestId("parent-current-pin-input"), "1243");
    await user.click(remove);
    expect(service.deletePin).toHaveBeenCalledWith("1243");
    await waitFor(() =>
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
    );
    service.getPinStatus.mockResolvedValue({
      has_pin: false,
      child_mode_default: false,
    });
    await user.click(screen.getByRole("button", { name: "Khóa góc bé" }));
    expect(await screen.findByText("Đặt mã PIN 4 số")).toBeVisible();
  });

  it("submits the current PIN and keeps the existing child-mode preference on change", async () => {
    const user = userEvent.setup();
    service.upsertPin.mockResolvedValue({ child_mode_default: true });
    await user.click(renderSettings());
    await user.type(
      await screen.findByTestId("parent-current-pin-input"),
      "1243",
    );
    await user.type(screen.getByTestId("parent-pin-input"), "4621");
    await user.click(screen.getByTestId("parent-pin-confirm-button"));
    expect(service.upsertPin).toHaveBeenCalledWith({
      current_pin: "1243",
      pin: "4621",
      child_mode_default: true,
    });
    await waitFor(() => expect(push).toHaveBeenCalledWith("/dashboard"));
    expect(
      screen.queryByText("Cập nhật PIN Khóa góc bé"),
    ).not.toBeInTheDocument();
  });

  it("does not show a setup form if the PIN status request fails", async () => {
    service.getPinStatus.mockRejectedValueOnce(new Error("unavailable"));
    const user = userEvent.setup();
    await user.click(renderSettings());
    expect(await screen.findByRole("alert")).toHaveTextContent("Chưa xác thực");
    expect(screen.queryByTestId("parent-pin-input")).not.toBeInTheDocument();
  });
});
