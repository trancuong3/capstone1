import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { ReadingManagementScreen } from "@/components/reading-management/reading-management-screen";
import {
  apiFetchFixture,
  installApiFetchFixture,
} from "@/test/fixtures/api-test-fixture";
import {
  bookFixture,
  childFixture,
  TEST_CHILD_ID,
} from "@/test/fixtures/report-data-fixture";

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

const NOW = "2026-11-28T03:00:00Z";

function installReminderFixture() {
  const writes: unknown[] = [];
  apiFetchFixture.mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path === "/profiles/children") return Response.json([childFixture]);
    if (path === "/books/catalog") return Response.json([bookFixture]);
    if (path === "/reading-management/reminders" && init?.method === "POST") {
      const payload = JSON.parse(String(init.body));
      writes.push(payload);
      return Response.json({
        ...payload,
        id: "fa000000-0000-4000-8000-000000000023",
        deleted_at: null,
        created_at: NOW,
        updated_at: NOW,
      });
    }
    if (path.startsWith("/reading-management/")) return Response.json([]);
    throw new Error("Unexpected isolated reminder route");
  });
  return writes;
}

async function openReminder() {
  const user = userEvent.setup();
  render(
    <AppServicesProvider>
      <ReadingManagementScreen />
    </AppServicesProvider>,
  );
  await screen.findByText("Chưa có lịch nhắc nào.");
  await user.click(screen.getByRole("button", { name: "Thêm lịch nhắc" }));
  const days = screen.getByRole("group", { name: "Lặp vào ngày" });
  const checkboxes = within(days).getAllByRole("checkbox");
  expect(checkboxes).toHaveLength(7);
  expect(checkboxes.every((box) => (box as HTMLInputElement).checked)).toBe(
    true,
  );
  for (const box of checkboxes) await user.click(box);
  return { user, days, checkboxes };
}

describe("Reminder weekday validation", () => {
  beforeEach(() => installApiFetchFixture());
  afterEach(() => vi.unstubAllGlobals());

  it("shows why a zero-day reminder cannot be submitted and never saves on cancel", async () => {
    const writes = installReminderFixture();
    const { user, days, checkboxes } = await openReminder();
    const submit = screen.getByRole("button", { name: "Tạo lịch nhắc" });
    expect(submit).toBeDisabled();
    const hint = within(days).getByText("Hãy chọn ít nhất một ngày nhắc.");
    expect(hint).toBeVisible();
    expect(days).toHaveAccessibleDescription(hint.textContent);
    await user.click(submit);
    fireEvent.submit(submit.closest("form")!); // defensive no-write guard
    expect(writes).toEqual([]);
    await user.click(checkboxes[0]);
    expect(submit).toBeEnabled();
    expect(
      within(days).queryByText("Hãy chọn ít nhất một ngày nhắc."),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Hủy" }));
    await screen.findByText("Chưa có lịch nhắc nào.");
    expect(writes).toEqual([]);
  });

  it("allows one valid day and preserves the default no-email payload", async () => {
    const writes = installReminderFixture();
    const { user, checkboxes } = await openReminder();
    await user.click(checkboxes[2]);
    const submit = screen.getByRole("button", { name: "Tạo lịch nhắc" });
    expect(submit).toBeEnabled();
    expect(
      screen.getByRole("checkbox", { name: /Gửi email cho phụ huynh/ }),
    ).not.toBeChecked();
    await user.click(submit);
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toMatchObject({
      child_id: TEST_CHILD_ID,
      weekdays: [2],
      timezone: "Asia/Ho_Chi_Minh",
      is_active: true,
      email_enabled: false,
    });
  });
});
