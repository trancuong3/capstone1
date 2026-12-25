import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { AdminParentsScreen } from "@/components/admin/admin-parents-screen";
import {
  AdminServicesContext,
  type AdminServices,
} from "@/components/providers/admin-services-provider";

const { list, getById, update, deactivate } = vi.hoisted(() => ({
  list: vi.fn(),
  getById: vi.fn(),
  update: vi.fn(),
  deactivate: vi.fn(),
}));

function renderScreen() {
  const services = {
    parents: { list, getById, update, deactivate },
  } as unknown as AdminServices;

  return render(
    <AdminServicesContext.Provider value={services}>
      <AdminParentsScreen />
    </AdminServicesContext.Provider>,
  );
}

describe("AdminParentsScreen", () => {
  beforeEach(() => {
    list.mockReset();
    getById.mockReset();
    update.mockReset();
    deactivate.mockReset();
  });

  it("renders parent profiles returned by the database service", async () => {
    list.mockResolvedValueOnce({
      items: [
        {
          id: "22222222-2222-4222-8222-222222222222",
          display_name: "Nguyen Van A",
          created_at: "2026-10-01T00:00:00Z",
          children_count: 2,
        },
      ],
      total: 1,
      limit: 10,
      offset: 0,
    });

    renderScreen();

    expect(
      await screen.findByRole(
        "heading",
        { name: "Nguyen Van A" },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(
      screen.queryByText(/22222222-2222-4222-8222-222222222222/),
    ).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Xem chi tiết/i })).toHaveAttribute(
      "href",
      "/admin/parents/22222222-2222-4222-8222-222222222222",
    );
    expect(list).toHaveBeenCalledWith({
      search: undefined,
      limit: 10,
      offset: 0,
    });
  });

  it("does not imply an empty directory until an outstanding request resolves", async () => {
    let resolveList!: (value: {
      items: Array<{
        id: string;
        display_name: string;
        created_at: string;
        children_count: number;
      }>;
      total: number;
      limit: number;
      offset: number;
    }) => void;
    list.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveList = resolve;
        }),
    );
    renderScreen();
    expect(
      screen.getByText("Đang tải danh sách phụ huynh…"),
    ).toBeInTheDocument();
    expect(screen.queryByText("0", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("Chưa có dữ liệu")).not.toBeInTheDocument();
    await waitFor(() => expect(list).toHaveBeenCalledOnce());
    await act(async () => {
      resolveList({
        items: [
          {
            id: "22222222-2222-4222-8222-222222222222",
            display_name: "Nguyen Van A",
            created_at: "2026-10-01T00:00:00Z",
            children_count: 2,
          },
        ],
        total: 13,
        limit: 10,
        offset: 0,
      });
    });
    expect(await screen.findByText("13", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("1–10 / 13")).toBeInTheDocument();
  });

  it("shows a safe error and allows retry when loading fails", async () => {
    list.mockRejectedValueOnce(new Error("internal server detail"));
    list.mockResolvedValueOnce({
      items: [],
      total: 0,
      limit: 10,
      offset: 0,
    });

    renderScreen();

    expect(
      await screen.findByText("Không thể tải danh sách phụ huynh"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("internal server detail"),
    ).not.toBeInTheDocument();

    expect(screen.queryByText("0", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("Chưa có dữ liệu")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Thử lại" }));

    await waitFor(() => {
      expect(list).toHaveBeenCalledTimes(2);
    });
  });

  it("does not offer account creation when the parent directory is empty", async () => {
    list.mockResolvedValueOnce({ items: [], total: 0, limit: 10, offset: 0 });
    renderScreen();
    expect(await screen.findByText("Chưa có hồ sơ phụ huynh")).toBeVisible();
    expect(screen.getByText("0", { exact: true })).toBeInTheDocument();
    expect(screen.getByText("Chưa có dữ liệu")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Thêm Parent|Tạo Parent/i }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Tải lại" })).toBeEnabled();
  });

  it("opens the edit dialog while loading and saves the selected parent's data once", async () => {
    const parent = {
      id: "22222222-2222-4222-8222-222222222222",
      display_name: "Nguyen Van A",
      created_at: "2026-10-01T00:00:00Z",
      children_count: 1,
    };
    const detail = {
      id: parent.id,
      display_name: parent.display_name,
      email: "parent@example.com",
      phone: "0900000000",
      created_at: parent.created_at,
      children: [],
      contact_info_status: "available",
    } as const;
    let resolveDetail!: (value: typeof detail) => void;
    list.mockResolvedValue({ items: [parent], total: 1, limit: 10, offset: 0 });
    getById.mockImplementationOnce(
      () =>
        new Promise<typeof detail>((resolve) => {
          resolveDetail = resolve;
        }),
    );
    update.mockResolvedValue({});

    renderScreen();
    await screen.findByRole("heading", { name: "Nguyen Van A" });
    fireEvent.click(screen.getByRole("button", { name: /Sửa/i }));

    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(
      screen.getByText("Đang tải thông tin tài khoản…"),
    ).toBeInTheDocument();
    expect(getById).toHaveBeenCalledWith(parent.id);

    await act(async () => {
      resolveDetail(detail);
    });
    expect(
      await screen.findByDisplayValue("parent@example.com"),
    ).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Tên hiển thị"), {
      target: { value: "Nguyen Van Updated" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Lưu thay đổi" }));

    await waitFor(() => {
      expect(update).toHaveBeenCalledTimes(1);
      expect(update).toHaveBeenCalledWith(parent.id, {
        display_name: "Nguyen Van Updated",
      });
    });
    expect(
      await screen.findByText("Đã cập nhật hồ sơ Parent."),
    ).toBeInTheDocument();
  });

  it("updates email and phone through one locked contact-information request", async () => {
    const parent = {
      id: "22222222-2222-4222-8222-222222222222",
      display_name: "Nguyen Van A",
      created_at: "2026-10-01T00:00:00Z",
      children_count: 0,
    };
    const detail = {
      id: parent.id,
      display_name: parent.display_name,
      email: "parent@example.com",
      phone: "0900000000",
      created_at: parent.created_at,
      children: [],
      contact_info_status: "available",
    } as const;
    let completeUpdate!: () => void;
    list.mockResolvedValue({ items: [parent], total: 1, limit: 10, offset: 0 });
    getById.mockResolvedValueOnce(detail);
    update.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          completeUpdate = () => resolve({});
        }),
    );

    renderScreen();
    await screen.findByRole("heading", { name: "Nguyen Van A" });
    fireEvent.click(screen.getByRole("button", { name: /Sửa/i }));
    const email = await screen.findByDisplayValue("parent@example.com");
    const phone = screen.getByDisplayValue("0900000000");
    fireEvent.change(email, { target: { value: "New.Parent@Example.com" } });
    fireEvent.change(phone, { target: { value: "0911111111" } });

    const saveButton = screen.getByRole("button", { name: "Lưu thay đổi" });
    fireEvent.click(saveButton);
    fireEvent.click(saveButton);

    expect(update).toHaveBeenCalledOnce();
    expect(update).toHaveBeenCalledWith(parent.id, {
      email: "new.parent@example.com",
      phone: "0911111111",
    });

    await act(async () => {
      completeUpdate();
    });
    expect(
      await screen.findByText("Đã cập nhật hồ sơ Parent."),
    ).toBeInTheDocument();
  });

  it("does not send an update when a contact field is cleared", async () => {
    const parent = {
      id: "22222222-2222-4222-8222-222222222222",
      display_name: "Nguyen Van A",
      created_at: "2026-10-01T00:00:00Z",
      children_count: 0,
    };
    list.mockResolvedValue({ items: [parent], total: 1, limit: 10, offset: 0 });
    getById.mockResolvedValue({
      id: parent.id,
      display_name: parent.display_name,
      email: "parent@example.com",
      phone: "0900000000",
      created_at: parent.created_at,
      children: [],
      contact_info_status: "available",
    });

    renderScreen();
    await screen.findByRole("heading", { name: "Nguyen Van A" });
    fireEvent.click(screen.getByRole("button", { name: /Sửa/i }));
    const email = await screen.findByDisplayValue("parent@example.com");
    fireEvent.change(email, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Lưu thay đổi" }));

    expect(
      await screen.findByText(/Hệ thống hiện không hỗ trợ xóa trống email/i),
    ).toBeInTheDocument();
    expect(update).not.toHaveBeenCalled();
  });
  it("soft-deletes a Parent through the API and removes it from the refreshed list", async () => {
    const parent = {
      id: "22222222-2222-4222-8222-222222222222",
      display_name: "Nguyen Van A",
      created_at: "2026-10-01T00:00:00Z",
      children_count: 2,
    };
    list
      .mockResolvedValueOnce({
        items: [parent],
        total: 1,
        limit: 10,
        offset: 0,
      })
      .mockResolvedValue({
        items: [],
        total: 0,
        limit: 10,
        offset: 0,
      });
    deactivate.mockResolvedValueOnce({ id: parent.id, active: 0 });

    renderScreen();
    expect(
      await screen.findByRole(
        "heading",
        { name: "Nguyen Van A" },
        { timeout: 5000 },
      ),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Vô hiệu hóa" }));
    expect(
      await screen.findByText(
        /tài khoản phụ huynh sẽ chuyển sang trạng thái ngừng hoạt động/i,
      ),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Vô hiệu hóa Parent" }));

    await waitFor(() => {
      expect(deactivate).toHaveBeenCalledWith(parent.id);
    });
    expect(
      await screen.findByText("Chưa có hồ sơ phụ huynh"),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: "Nguyen Van A" }),
    ).not.toBeInTheDocument();
  });
});
