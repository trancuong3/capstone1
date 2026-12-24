import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AdminBooksScreen } from "@/components/admin/admin-books-screen";
import {
  adminBookListItemFixture,
  createAdminServiceFixture,
  withAdminFixture,
} from "@/test/fixtures/admin-service-fixture";
import type { AdminBookListItemUI } from "@/types/admin";

const first = adminBookListItemFixture;
const second: AdminBookListItemUI = {
  ...first,
  book: {
    ...first.book,
    id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    title: "Sách khác",
  },
  needs_review_count: 0,
};
const matched: AdminBookListItemUI = {
  ...first,
  book: {
    ...first.book,
    id: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    title: "Sách đích",
  },
  needs_review_count: 2,
};

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function heading(item: AdminBookListItemUI) {
  return screen.queryByRole("heading", { name: item.book.title });
}

async function advanceListDebounce() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
}

function confirmFirstDelete() {
  fireEvent.click(screen.getAllByRole("button", { name: "Xóa sách" })[0]!);
  const dialog = screen.getByRole("dialog", { name: "Xác nhận xóa sách" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Xóa sách" }));
}

function search(value: string) {
  fireEvent.change(
    screen.getByRole("searchbox", {
      name: "Tìm theo tên sách, tiêu đề hoặc tác giả",
    }),
    { target: { value } },
  );
}

function expectTotal(value: number) {
  expect(
    within(screen.getByTestId("books-kpi-total")).getByText(String(value), {
      exact: true,
    }),
  ).toBeInTheDocument();
}

afterEach(() => vi.useRealTimers());

describe("Admin catalog confirmed delete consistency", () => {
  it.each(["filter-response-first", "delete-response-first"] as const)(
    "keeps the current search result after %s",
    async (order) => {
      vi.useFakeTimers();
      const services = createAdminServiceFixture();
      const filterResult = deferred<readonly AdminBookListItemUI[]>();
      const deletion = deferred<{ book_id: string; is_deleted: true }>();
      services.books.list
        .mockResolvedValueOnce([first, second, matched])
        .mockImplementation(() => filterResult.promise);
      services.books.delete.mockImplementation(() => deletion.promise);
      render(withAdminFixture(<AdminBooksScreen />, services));
      await advanceListDebounce();
      expect(heading(first)).toBeInTheDocument();
      expect(heading(second)).toBeInTheDocument();
      expectTotal(3);

      // During debounce the old results are visible and the admin may confirm
      // the explicitly named first book before the new query has returned.
      search(matched.book.title);
      confirmFirstDelete();
      expect(services.books.delete).toHaveBeenCalledExactlyOnceWith(
        first.book.id,
      );
      await advanceListDebounce();
      expect(services.books.list).toHaveBeenCalledTimes(2);
      if (order === "filter-response-first") {
        await act(async () => {
          filterResult.resolve([matched]);
        });
        expect(heading(matched)).toBeInTheDocument();
      }
      await act(async () => {
        deletion.resolve({ book_id: first.book.id, is_deleted: true });
      });
      if (order === "delete-response-first") {
        await act(async () => {
          filterResult.resolve([matched]);
        });
      }

      expect(heading(matched)).toBeInTheDocument();
      expect(heading(first)).not.toBeInTheDocument();
      expect(heading(second)).not.toBeInTheDocument();
      expectTotal(2);
      expect(services.books.list).toHaveBeenCalledTimes(
        order === "filter-response-first" ? 2 : 3,
      );
      expect(screen.getByRole("status")).toHaveTextContent("Đã xóa sách");
    },
  );

  it("decrements the real catalog total after a settled filtered delete without an extra GET", async () => {
    vi.useFakeTimers();
    const services = createAdminServiceFixture();
    services.books.list
      .mockResolvedValueOnce([first, second, matched])
      .mockResolvedValueOnce([first]);
    services.books.delete.mockResolvedValue({
      book_id: first.book.id,
      is_deleted: true,
    });
    render(withAdminFixture(<AdminBooksScreen />, services));
    await advanceListDebounce();
    search(first.book.title);
    await advanceListDebounce();
    expectTotal(3);
    expect(heading(second)).not.toBeInTheDocument();
    confirmFirstDelete();
    await act(async () => {});
    expect(heading(first)).not.toBeInTheDocument();
    expectTotal(2);
    expect(services.books.list).toHaveBeenCalledTimes(2);
  });

  it("does not issue a duplicate scheduled search when a fast delete completes during debounce", async () => {
    vi.useFakeTimers();
    const services = createAdminServiceFixture();
    const deletion = deferred<{ book_id: string; is_deleted: true }>();
    services.books.list
      .mockResolvedValueOnce([first, second, matched])
      .mockResolvedValueOnce([matched]);
    services.books.delete.mockImplementation(() => deletion.promise);
    render(withAdminFixture(<AdminBooksScreen />, services));
    await advanceListDebounce();
    search(matched.book.title);
    confirmFirstDelete();
    await act(async () => {
      deletion.resolve({ book_id: first.book.id, is_deleted: true });
    });
    await advanceListDebounce();
    expect(services.books.list).toHaveBeenCalledTimes(2);
    expect(heading(matched)).toBeInTheDocument();
    expect(heading(second)).not.toBeInTheDocument();
    expectTotal(2);
  });

  it("does not reload a catalog screen after it unmounts during deletion", async () => {
    vi.useFakeTimers();
    const services = createAdminServiceFixture();
    const deletion = deferred<{ book_id: string; is_deleted: true }>();
    services.books.list.mockResolvedValueOnce([first, second, matched]);
    services.books.delete.mockImplementation(() => deletion.promise);
    const view = render(withAdminFixture(<AdminBooksScreen />, services));
    await advanceListDebounce();
    search(matched.book.title);
    confirmFirstDelete();
    view.unmount();
    await act(async () => {
      deletion.resolve({ book_id: first.book.id, is_deleted: true });
    });
    await advanceListDebounce();
    expect(services.books.list).toHaveBeenCalledTimes(1);
  });

  it("leaves full-catalog KPIs unknown until a full catalog query succeeds", async () => {
    vi.useFakeTimers();
    const services = createAdminServiceFixture();
    services.books.list
      .mockResolvedValueOnce([matched])
      .mockResolvedValueOnce([first, second, matched]);
    render(withAdminFixture(<AdminBooksScreen />, services));
    search(matched.book.title);
    await advanceListDebounce();
    expect(heading(matched)).toBeInTheDocument();
    expect(
      within(screen.getByTestId("books-kpi-total")).getByText("—", {
        exact: true,
      }),
    ).toBeInTheDocument();
    search("");
    await advanceListDebounce();
    expectTotal(3);
  });
});
