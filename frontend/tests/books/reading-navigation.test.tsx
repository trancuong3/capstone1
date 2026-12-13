import { act, fireEvent, render, screen } from "@testing-library/react";
import type { AnchorHTMLAttributes } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { BookCard } from "@/components/books/book-card";
import { FamilyReadingDesk } from "@/components/dashboard/family-reading-desk";
import { AppServicesProvider } from "@/components/providers/app-services-provider";
import { bookFixture, childFixture } from "@/test/fixtures/report-data-fixture";

const state = vi.hoisted(() => ({ pending: false, mobile: false }));
vi.mock("next/link", () => ({
  useLinkStatus: () => ({ pending: state.pending }),
  default: ({
    prefetch,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    prefetch?: boolean | null;
  }) => <a {...props} data-prefetch={prefetch === false ? "off" : "auto"} />,
}));
vi.mock("@/components/dashboard/use-is-mobile-viewport", () => ({
  useIsMobileViewport: () => state.mobile,
}));

afterEach(() => {
  state.pending = false;
  state.mobile = false;
});

describe.each([false, true])("Navigation to a book (mobile %s)", (mobile) => {
  it("warms only the chosen book and keeps the accessible name during navigation", () => {
    state.mobile = mobile;
    const warm = vi.fn();
    const card = () => <BookCard book={bookFixture} onOpenIntent={warm} />;
    const view = render(card());
    const name = `Đọc sách ${bookFixture.title}`;
    const link = screen.getByRole("link", { name });
    expect(link).toHaveAttribute("data-prefetch", "off");
    expect(warm).not.toHaveBeenCalled();
    fireEvent.pointerDown(link);
    fireEvent.focus(link);
    expect(warm).toHaveBeenCalledOnce();
    state.pending = true;
    view.rerender(card());
    expect(screen.getByRole("link", { name })).toBe(link);
    expect(link.querySelector('[aria-busy="true"]')).toBeVisible();
    state.pending = false;
    view.rerender(card());
    expect(link.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("acknowledges a slow shelf transition and re-enables the button if it ends in place", async () => {
    state.mobile = mobile;
    let finish!: () => void;
    const waiting = new Promise<void>((done) => {
      finish = done;
    });
    const choose = vi.fn(() => waiting);
    render(
      <AppServicesProvider>
        <FamilyReadingDesk
          child={childFixture}
          hasProfiles
          onChooseBook={choose}
          summarySource="dashboard-summary"
        />
      </AppServicesProvider>,
    );
    const open = screen.getByRole("button", { name: "Chọn sách" });
    fireEvent.click(open);
    expect(open).toHaveAttribute("aria-busy", "true");
    expect(open).toBeDisabled();
    fireEvent.click(open);
    expect(choose).toHaveBeenCalledOnce();
    await act(async () => finish());
    expect(open).toBeEnabled();
    expect(open).not.toHaveAttribute("aria-busy", "true");
  });
});
