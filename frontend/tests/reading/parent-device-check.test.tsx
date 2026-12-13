import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import DeviceCheckPage from "@/app/(app)/device-permissions/check/page";

const { requestAccess } = vi.hoisted(() => ({ requestAccess: vi.fn() }));
vi.mock("@/hooks/use-reading-services", () => ({
  useReadingServices: () => ({ devicePermissionService: { requestAccess } }),
}));

it("only requests the selected device on click and keeps individual results across retries", async () => {
  const user = userEvent.setup();
  requestAccess
    .mockResolvedValueOnce({ verified: true, message: "Micro đã sẵn sàng" })
    .mockResolvedValueOnce({ verified: false, message: "Camera đang bận" })
    .mockResolvedValueOnce({ verified: true, message: "Camera đã sẵn sàng" });
  render(<DeviceCheckPage />);
  expect(requestAccess).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Kiểm tra micro" }));
  expect(requestAccess).toHaveBeenNthCalledWith(1, "microphone");
  expect(await screen.findByRole("status")).toHaveTextContent(
    "Micro đã sẵn sàng",
  );
  const camera = screen.getByRole("button", { name: "Kiểm tra camera" });
  await user.click(camera);
  expect(requestAccess).toHaveBeenNthCalledWith(2, "camera");
  expect(await screen.findByRole("alert")).toHaveTextContent("Camera đang bận");
  await user.click(camera);
  expect(requestAccess).toHaveBeenNthCalledWith(3, "camera");
  expect(await screen.findByText("Camera đã sẵn sàng")).toBeInTheDocument();
  expect(screen.getByText("Micro đã sẵn sàng")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
