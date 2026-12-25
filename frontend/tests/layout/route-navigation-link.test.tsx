import { act, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type ReactNode } from "react";
import { BookOpen } from "lucide-react";
import { MobileMoreSheet } from "@/components/layout/mobile-more-sheet";
import { RouteNavigationLink } from "@/components/common/route-navigation-link";
import {
  MobileBottomNav,
  ADMIN_MOBILE_PRIMARY_TABS,
  ADMIN_MOBILE_MORE_ITEMS,
  PARENT_MOBILE_MORE_ITEMS,
} from "@/components/layout/mobile-bottom-nav";

const mock = vi.hoisted(() => ({ pending: false }));
vi.mock("next/link", () => ({
  default: ({
    href,
    prefetch,
    children,
    ...props
  }: {
    href: string;
    prefetch?: boolean | null;
    children: ReactNode;
  }) => (
    <a
      href={href}
      data-prefetch={prefetch === null ? "auto" : String(prefetch)}
      {...props}
    >
      {children}
    </a>
  ),
  useLinkStatus: () => ({ pending: mock.pending }),
}));

const originalConnection = Object.getOwnPropertyDescriptor(
  navigator,
  "connection",
);
function setConnection(options: {
  saveData?: boolean;
  effectiveType?: string;
}) {
  const network = Object.assign(new EventTarget(), options);
  Object.defineProperty(navigator, "connection", {
    configurable: true,
    value: network,
  });
  return network;
}
afterEach(() => {
  mock.pending = false;
  if (originalConnection)
    Object.defineProperty(navigator, "connection", originalConnection);
  else Reflect.deleteProperty(navigator, "connection");
  vi.restoreAllMocks();
});

describe("Bounded route navigation warmup", () => {
  it("uses partial Next prefetch for only the two other core mobile tabs, not the active tab or scanner", () => {
    setConnection({ effectiveType: "4g" });
    render(<MobileBottomNav pathname="/dashboard" />);
    expect(screen.getByRole("link", { name: "Tổng quan" })).toHaveAttribute(
      "data-prefetch",
      "false",
    );
    expect(screen.getByRole("link", { name: "Sách" })).toHaveAttribute(
      "data-prefetch",
      "auto",
    );
    expect(screen.getByRole("link", { name: "Chơi" })).toHaveAttribute(
      "data-prefetch",
      "auto",
    );
    expect(screen.getByRole("link", { name: "Quét" })).toHaveAttribute(
      "data-prefetch",
      "false",
    );
  });
  it("never warms admin, individual reading sessions, or parent-only routes even if explicitly requested", () => {
    setConnection({ effectiveType: "4g" });
    const view = render(
      <MobileBottomNav
        pathname="/admin/books"
        tabs={ADMIN_MOBILE_PRIMARY_TABS}
      />,
    );
    for (const link of screen.getAllByRole("link"))
      expect(link).toHaveAttribute("data-prefetch", "false");
    view.rerender(
      <>
        <RouteNavigationLink warmCore href="/reading/synthetic">
          Reading
        </RouteNavigationLink>
        <RouteNavigationLink warmCore href="/reports">
          Reports
        </RouteNavigationLink>
      </>,
    );
    for (const link of screen.getAllByRole("link"))
      expect(link).toHaveAttribute("data-prefetch", "false");
  });
  it("stops speculative prefetch when the connection becomes slow or data saver is enabled", () => {
    const network = setConnection({ effectiveType: "4g", saveData: false });
    render(
      <RouteNavigationLink warmCore href="/books">
        Books
      </RouteNavigationLink>,
    );
    const link = screen.getByRole("link");
    expect(link).toHaveAttribute("data-prefetch", "auto");
    act(() => {
      Object.assign(network, { saveData: true });
      network.dispatchEvent(new Event("change"));
    });
    expect(link).toHaveAttribute("data-prefetch", "false");
    act(() => {
      Object.assign(network, { saveData: false, effectiveType: "2g" });
      network.dispatchEvent(new Event("change"));
    });
    expect(link).toHaveAttribute("data-prefetch", "false");
    expect(link).toHaveAttribute("href", "/books");
  });
  it("keeps links usable with a read-only connection snapshot without event methods", () => {
    Object.defineProperty(navigator, "connection", {
      configurable: true,
      value: { effectiveType: "4g", saveData: true },
    });
    const view = render(
      <RouteNavigationLink warmCore href="/books">
        Books
      </RouteNavigationLink>,
    );
    expect(screen.getByRole("link", { name: "Books" })).toHaveAttribute(
      "data-prefetch",
      "false",
    );
    expect(screen.getByRole("link", { name: "Books" })).toHaveAttribute(
      "href",
      "/books",
    );
    view.unmount();
  });
  it.each([
    ["parent", PARENT_MOBILE_MORE_ITEMS],
    ["admin", ADMIN_MOBILE_MORE_ITEMS],
  ] as const)("never prefetches links in the %s More sheet", (_, items) => {
    setConnection({ effectiveType: "4g" });
    render(
      <MobileMoreSheet
        isOpen
        items={items}
        onClose={vi.fn()}
        pathname="/dashboard"
      />,
    );
    const links = within(screen.getByRole("dialog")).getAllByRole("link");
    expect(links).toHaveLength(items.length);
    for (const link of links)
      expect(link).toHaveAttribute("data-prefetch", "false");
  });

  it("keeps the clicked More-sheet link mounted to show real pending feedback", () => {
    const items = [{ href: "/reports", label: "Tiến bộ", icon: BookOpen }];
    const onClose = vi.fn();
    const sheet = (isOpen: boolean) => (
      <MobileMoreSheet
        isOpen={isOpen}
        items={items}
        onClose={onClose}
        pathname="/dashboard"
      />
    );
    const view = render(sheet(true));
    const link = within(screen.getByRole("dialog")).getByRole("link");
    expect(link).toHaveAttribute("data-prefetch", "false");
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    mock.pending = true;
    view.rerender(sheet(false));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(link.isConnected).toBe(true);
    expect(screen.getByRole("status")).toHaveTextContent("Đang tải");
    mock.pending = false;
    view.rerender(sheet(false));
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it("shows feedback on actual Next pending state and clears when interrupted or completed", () => {
    const view = render(
      <RouteNavigationLink href="/books">Books</RouteNavigationLink>,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    mock.pending = true;
    view.rerender(
      <RouteNavigationLink href="/books">Books</RouteNavigationLink>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Đang tải");
    expect(screen.getByRole("link", { name: "Books" })).toHaveAttribute(
      "href",
      "/books",
    );
    mock.pending = false;
    view.rerender(
      <RouteNavigationLink href="/books">Books</RouteNavigationLink>,
    );
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });
});
