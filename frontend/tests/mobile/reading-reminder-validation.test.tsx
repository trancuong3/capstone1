import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { AuthRuntimeContext } from "@/components/auth/auth-service-provider";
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
  TEST_FOREIGN_CHILD_ID,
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

  it.each([TEST_CHILD_ID, TEST_FOREIGN_CHILD_ID])(
    "loads the confirmed child once and waits for selection if link %s is stale",
    async (requestedChildId) => {
      let resolveChildren!: (response: Response) => void;
      const pendingChildren = new Promise<Response>((resolve) => {
        resolveChildren = resolve;
      });
      const reads: URL[] = [];
      apiFetchFixture.mockImplementation(async (input) => {
        const url = new URL(String(input));
        if (url.pathname === "/profiles/children") return pendingChildren;
        reads.push(url);
        if (url.pathname === "/books/catalog")
          return Response.json([bookFixture]);
        if (url.pathname.startsWith("/reading-management/"))
          return Response.json([]);
        throw new Error("Unexpected isolated management route");
      });
      render(
        <AppServicesProvider>
          <ReadingManagementScreen requestedChildId={requestedChildId} />
        </AppServicesProvider>,
      );
      await waitFor(() => expect(apiFetchFixture).toHaveBeenCalled());
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      await act(async () => {
        resolveChildren(Response.json([childFixture]));
      });
      if (requestedChildId !== TEST_CHILD_ID) {
        const picker = await screen.findByLabelText("Hồ sơ bé");
        expect(picker).toHaveValue("");
        expect(reads).toHaveLength(0);
        expect(
          screen.getByText("Hồ sơ đã thay đổi. Hãy chọn lại."),
        ).toBeVisible();
        await userEvent.setup().selectOptions(picker, TEST_CHILD_ID);
      }
      await screen.findByText("Chưa có lịch nhắc nào.");
      const catalogs = reads.filter((url) => url.pathname === "/books/catalog");
      const management = reads.filter((url) =>
        url.pathname.startsWith("/reading-management/"),
      );
      expect({
        grades: catalogs.map((url) => url.searchParams.get("grade")),
        managementReads: management.length,
        childIds: [
          ...new Set(management.map((url) => url.searchParams.get("child_id"))),
        ],
      }).toEqual({
        grades: ["2"],
        managementReads: 5,
        childIds: [TEST_CHILD_ID],
      });
    },
  );

  it("retries a failed child list without reading an unconfirmed profile", async () => {
    let profileCalls = 0;
    const reads: URL[] = [];
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/profiles/children") {
        profileCalls += 1;
        return profileCalls === 1
          ? Response.json(
              { detail: "synthetic profile failure" },
              { status: 400 },
            )
          : Response.json([childFixture]);
      }
      reads.push(url);
      if (url.pathname === "/books/catalog")
        return Response.json([bookFixture]);
      if (url.pathname.startsWith("/reading-management/"))
        return Response.json([]);
      throw new Error("Unexpected isolated management route");
    });
    const user = userEvent.setup();
    render(
      <AppServicesProvider>
        <ReadingManagementScreen requestedChildId={TEST_CHILD_ID} />
      </AppServicesProvider>,
    );
    await screen.findByText("Không tải được hồ sơ bé. Vui lòng thử lại.");
    expect(reads).toHaveLength(0);
    const reload = screen.getByRole("button", { name: "Tải lại" });
    expect(reload).toBeEnabled();
    await user.click(reload);
    await screen.findByText("Chưa có lịch nhắc nào.");
    expect(profileCalls).toBe(2);
    expect(reads).toHaveLength(6);
    expect(
      screen.queryByText("Không tải được hồ sơ bé. Vui lòng thử lại."),
    ).not.toBeInTheDocument();
  });

  it("syncs native reminders only after the selected child's confirmed load", async () => {
    const sibling = {
      ...childFixture,
      id: "11000000-0000-4000-8000-000000000003",
      alias: "Bé thứ hai",
      grade: 3,
    };
    const reminderId = "fa000000-0000-4000-8000-000000000024";
    let releaseSibling!: (response: Response) => void;
    const siblingReminders = new Promise<Response>((resolve) => {
      releaseSibling = resolve;
    });
    const calls: Array<{ action: string; reminders: Array<{ id: string }> }> =
      [];
    const port = {
      onmessage: null as ((event: { data: string }) => void) | null,
      postMessage(message: string) {
        const payload = JSON.parse(message);
        calls.push(payload);
        port.onmessage?.({
          data: JSON.stringify({
            requestId: payload.requestId,
            ok: true,
            status: "SYNCED",
            scheduledCount: payload.reminders.length,
          }),
        });
      },
    };
    vi.stubGlobal("ViReadNativeReminder", port);
    const requestedReminders: string[] = [];
    apiFetchFixture.mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/profiles/children")
        return Response.json([childFixture, sibling]);
      if (url.pathname === "/books/catalog")
        return Response.json([bookFixture]);
      if (url.pathname === "/reading-management/reminders") {
        const childId = url.searchParams.get("child_id") ?? "";
        requestedReminders.push(childId);
        if (childId === sibling.id) {
          return requestedReminders.filter((id) => id === sibling.id).length ===
            1
            ? siblingReminders
            : Response.json([]);
        }
        return Response.json([
          {
            id: reminderId,
            child_id: childFixture.id,
            remind_at: "19:00:00",
            weekdays: [1],
            timezone: "Asia/Ho_Chi_Minh",
            is_active: true,
            deleted_at: null,
            created_at: NOW,
            updated_at: NOW,
          },
        ]);
      }
      if (url.pathname.startsWith("/reading-management/"))
        return Response.json([]);
      throw new Error("Unexpected isolated management route");
    });
    const user = userEvent.setup();
    render(
      <AuthRuntimeContext.Provider
        value={{
          initializationFailure: null,
          isPasswordRecovery: false,
          lastEvent: "SIGNED_IN",
          mode: "supabase",
          status: "ready",
          session: {
            expires_at: null,
            user: {
              id: childFixture.parent_id,
              email: "fixture@example.test",
              display_name: "Fixture Parent",
            },
          },
        }}
      >
        <AppServicesProvider>
          <ReadingManagementScreen requestedChildId={TEST_CHILD_ID} />
        </AppServicesProvider>
      </AuthRuntimeContext.Provider>,
    );
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toMatchObject({
      action: "syncReminders",
      reminders: [{ id: reminderId }],
    });
    await user.selectOptions(screen.getByLabelText("Hồ sơ bé"), sibling.id);
    await waitFor(() =>
      expect(requestedReminders).toEqual([TEST_CHILD_ID, sibling.id]),
    );
    expect(calls).toHaveLength(1);
    await act(async () => {
      releaseSibling(
        Response.json(
          { detail: "synthetic reminder failure" },
          { status: 400 },
        ),
      );
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Tải lại" })).toBeEnabled(),
    );
    expect(calls).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "Tải lại" }));
    await waitFor(() =>
      expect(requestedReminders).toEqual([
        TEST_CHILD_ID,
        sibling.id,
        sibling.id,
      ]),
    );
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[1]).toMatchObject({ action: "syncReminders", reminders: [] });
  });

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
