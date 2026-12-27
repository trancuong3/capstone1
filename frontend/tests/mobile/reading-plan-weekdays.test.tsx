import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { ReadingManagementScreen } from "@/components/reading-management/reading-management-screen";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import { bookFixture, childFixture } from "@/test/fixtures/report-data-fixture";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn() }),
}));
vi.mock("@/lib/supabase/client", () => ({
  createBrowserSupabaseClient: () => ({
    auth: {
      initialize: async () => ({ error: null }),
      getSession: async () => ({
        data: { session: { access_token: "isolated-reminder-token" } },
        error: null,
      }),
    },
  }),
}));
vi.mock("@/lib/supabase/config", () => ({
  getApiBaseUrl: () => "http://127.0.0.1:8000",
}));

function installPlanFixture() {
  const writes: unknown[] = [];
  apiFetchFixture.mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/profiles/children") return Response.json([childFixture]);
    if (path === "/books/catalog") return Response.json([bookFixture]);
    if (path === "/reading-management/plans" && init?.method === "POST") {
      writes.push(JSON.parse(String(init.body)));
      throw new Error("Unexpected plan write in validation test");
    }
    if (path.startsWith("/reading-management/")) return Response.json([]);
    throw new Error("Unexpected isolated plan route");
  });
  return writes;
}

describe("Reading plan weekday validation", () => {
  beforeEach(() => installApiFetchFixture());
  afterEach(() => vi.unstubAllGlobals());

  it("explains zero selected days and clears the hint as soon as corrected", async () => {
    const writes = installPlanFixture();
    const user = userEvent.setup();
    render(
      <AppServicesProvider>
        <ReadingManagementScreen />
      </AppServicesProvider>,
    );
    await screen.findByText("Chưa có kế hoạch đọc tuần");
    await user.click(screen.getByRole("button", { name: "Thêm kế hoạch" }));
    const days = screen.getByRole("group", { name: "Ngày đọc mỗi tuần" });
    const boxes = within(days).getAllByRole("checkbox");
    for (const box of boxes) {
      if ((box as HTMLInputElement).checked) await user.click(box);
    }
    const submit = screen.getByRole("button", { name: "Tạo kế hoạch tuần" });
    const hint = within(days).getByText(
      "Hãy chọn ít nhất một ngày đọc trong tuần.",
    );
    expect(submit).toBeDisabled();
    expect(days).toHaveAccessibleDescription(hint.textContent);
    fireEvent.submit(submit.closest("form")!);
    expect(writes).toEqual([]);
    await user.click(boxes[4]);
    expect(submit).toBeEnabled();
    expect(
      screen.queryByText("Hãy chọn ít nhất một ngày đọc trong tuần."),
    ).not.toBeInTheDocument();
    expect(writes).toEqual([]);
  });
});
