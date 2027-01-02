import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AdminBooksScreen } from "@/components/admin/admin-books-screen";
import {
  adminBookListItemFixture,
  createAdminServiceFixture,
  withAdminFixture,
} from "@/test/fixtures/admin-service-fixture";
import type { AdminBookListItemUI } from "@/types/admin";

afterEach(() => vi.useRealTimers());

describe("Admin catalog Vietnamese search", () => {
  it("matches accentless title/name/author with a fresh scoped catalog and no stale matches", async () => {
    vi.useFakeTimers();
    const row = (
      id: number,
      title: string,
      name: string,
      author: string,
    ): AdminBookListItemUI => ({
      ...adminBookListItemFixture,
      book: {
        ...adminBookListItemFixture.book,
        id: `10000000-0000-4000-8000-${String(id).padStart(12, "0")}`,
        title,
        name,
        author,
      },
    });
    const first = row(1, "Hạt đậu nhỏ - QA", "Gieo cây", "An");
    const second = row(2, "Đọc vui", "Hạt đậu lớn - QA", "Bình");
    const third = row(3, "Vườn cây", "Sách mới", "Hạt Đậu");
    const other = row(4, "Bầu trời", "Mây", "Lan");
    const services = createAdminServiceFixture();
    let rows = [first, second, third, other];
    // The legacy deployed API returns accent-sensitive filtered results.
    services.books.list.mockImplementation(async (query) =>
      rows.filter(
        ({ book }) =>
          !query?.search?.trim() ||
          [book.title, book.name, book.author].some((value) =>
            value
              ?.toLocaleLowerCase("vi")
              .includes(query.search!.toLocaleLowerCase("vi")),
          ),
      ),
    );
    render(withAdminFixture(<AdminBooksScreen />, services));
    async function settle() {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200);
      });
    }
    await settle();
    expect(
      screen.getByRole("heading", { name: other.book.title }),
    ).toBeInTheDocument();
    const searchBox = screen.getByRole("searchbox", {
      name: "Tìm theo tên sách, tiêu đề hoặc tác giả",
    });
    fireEvent.change(searchBox, { target: { value: "hat dau" } });
    await settle();
    for (const item of [first, second, third])
      expect(
        screen.getByRole("heading", { name: item.book.title }),
      ).toBeInTheDocument();
    expect(
      screen.queryByRole("heading", { name: other.book.title }),
    ).not.toBeInTheDocument();
    expect(services.books.list).toHaveBeenLastCalledWith({
      search: undefined,
      lifecycle_status: undefined,
      verification_status: undefined,
    });
    // Newly removed results must never be reused from a previous read.
    rows = [third, other];
    fireEvent.change(searchBox, { target: { value: "HAT DAU" } });
    await settle();
    expect(
      screen.queryByRole("heading", { name: first.book.title }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("heading", { name: third.book.title }),
    ).toBeInTheDocument();
    // Explicit accents are still sent untouched to the backend.
    fireEvent.change(searchBox, { target: { value: "Hạt Đậu" } });
    await settle();
    expect(services.books.list).toHaveBeenLastCalledWith({
      search: "Hạt Đậu",
      lifecycle_status: undefined,
      verification_status: undefined,
    });
    expect(
      screen.getByRole("heading", { name: third.book.title }),
    ).toBeInTheDocument();
  });

  it("keeps lifecycle and OCR filters server-side and paginates the fresh matches exactly once", async () => {
    vi.useFakeTimers();
    const makeRow = (
      index: number,
      title: string,
      lifecycle: "ACTIVE" | "RETIRED" = "ACTIVE",
      reviews = 1,
    ): AdminBookListItemUI => ({
      ...adminBookListItemFixture,
      book: {
        ...adminBookListItemFixture.book,
        id: `10000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        title,
        lifecycle_status: lifecycle,
      },
      needs_review_count: reviews,
    });
    const matches = Array.from({ length: 12 }, (_, i) =>
      makeRow(i + 1, `Hạt đậu ${i + 1}`),
    );
    const excluded = [
      makeRow(13, "Hạt đậu nghỉ", "RETIRED"),
      makeRow(14, "Hạt đậu đã duyệt", "ACTIVE", 0),
      makeRow(15, "Bầu trời"),
    ];
    const services = createAdminServiceFixture();
    services.books.list.mockImplementation(async (query) =>
      [...matches, ...excluded].filter(
        (item) =>
          (!query?.lifecycle_status ||
            item.book.lifecycle_status === query.lifecycle_status) &&
          (!query?.verification_status || item.needs_review_count > 0) &&
          (!query?.search?.trim() || item.book.title.includes(query.search)),
      ),
    );
    render(withAdminFixture(<AdminBooksScreen />, services));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Vòng đời" }), {
      target: { value: "ACTIVE" },
    });
    fireEvent.change(screen.getByRole("combobox", { name: "Trạng thái OCR" }), {
      target: { value: "NEEDS_REVIEW" },
    });
    fireEvent.change(
      screen.getByRole("searchbox", {
        name: "Tìm theo tên sách, tiêu đề hoặc tác giả",
      }),
      { target: { value: "hat dau" } },
    );
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200);
    });
    expect(services.books.list).toHaveBeenCalledTimes(2); // initial list + one scoped search
    expect(services.books.list).toHaveBeenLastCalledWith({
      search: undefined,
      lifecycle_status: "ACTIVE",
      verification_status: "NEEDS_REVIEW",
    });
    const visible = () =>
      [...matches, ...excluded]
        .filter((item) =>
          screen.queryByRole("heading", { name: item.book.title }),
        )
        .map((item) => item.book.id);
    expect(visible()).toEqual(matches.slice(0, 10).map((item) => item.book.id));
    fireEvent.click(screen.getAllByRole("button", { name: "Tiếp" })[0]!);
    expect(visible()).toEqual(matches.slice(10).map((item) => item.book.id));
    expect(services.books.list).toHaveBeenCalledTimes(2); // page navigation does not re-fetch/reorder
  });
});
