import { fireEvent, render, screen } from "@testing-library/react";
import { createRef, type AnchorHTMLAttributes } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { IntentLink } from "@/components/common/intent-link";

vi.mock("next/link", () => ({
  default: ({
    prefetch,
    ...props
  }: AnchorHTMLAttributes<HTMLAnchorElement> & {
    prefetch?: boolean | null;
  }) => <a {...props} data-prefetch={prefetch === false ? "off" : "auto"} />,
}));

afterEach(() => vi.unstubAllGlobals());

describe("IntentLink", () => {
  it.each(["focus", "pointerDown", "mouseEnter"] as const)(
    "waits for %s and keeps the existing handlers and ref",
    (event) => {
      const onIntent = vi.fn();
      const ref = createRef<HTMLAnchorElement>();
      const destination = (id: string) => (
        <IntentLink
          href={`/reports?childId=${id}`}
          onFocus={onIntent}
          onPointerDown={onIntent}
          onMouseEnter={onIntent}
          ref={ref}
        >
          Reports
        </IntentLink>
      );
      const view = render(destination("first"));
      const link = screen.getByRole("link", { name: "Reports" });
      expect(ref.current).toBe(link);
      expect(link).toHaveAttribute("data-prefetch", "off");
      fireEvent[event](link);
      expect(onIntent).toHaveBeenCalledOnce();
      expect(link).toHaveAttribute("data-prefetch", "auto");
      view.rerender(destination("second"));
      expect(link).toHaveAttribute("data-prefetch", "off");
    },
  );

  it.each([
    { onLine: false },
    { onLine: true, connection: { saveData: true } },
    { onLine: true, connection: { effectiveType: "2g" } },
    { onLine: true, connection: { effectiveType: "slow-2g" } },
  ])(
    "leaves navigation available on constrained connections (%j)",
    (network) => {
      vi.stubGlobal("navigator", network);
      render(<IntentLink href="/reports">Reports</IntentLink>);
      const link = screen.getByRole("link", { name: "Reports" });
      fireEvent.pointerDown(link);
      expect(link).toHaveAttribute("data-prefetch", "off");
      expect(link).toHaveAttribute("href", "/reports");
    },
  );
});
