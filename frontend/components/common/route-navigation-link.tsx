"use client";

import Link, { useLinkStatus } from "next/link";
import { type ComponentProps, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { NavigationFeedbackBar } from "@/components/common/navigation-feedback";
import { useTranslations } from "@/hooks/use-i18n";

// Only low-cost, frequently used child destinations. Never speculatively load
// individual reading sessions, parent-only reports, OCR, admin or model pages.
const CORE_DESTINATIONS = new Set(["/dashboard", "/books", "/entertainment"]);

type NetworkInformation = Partial<
  Pick<EventTarget, "addEventListener" | "removeEventListener">
> & {
  readonly saveData?: boolean;
  readonly effectiveType?: string;
};
function connection(): NetworkInformation | undefined {
  return typeof navigator === "undefined"
    ? undefined
    : (navigator as Navigator & { connection?: NetworkInformation }).connection;
}

function getCanWarm(): boolean {
  if (typeof navigator === "undefined" || typeof document === "undefined")
    return false;
  const network = connection();
  return (
    navigator.onLine !== false &&
    document.visibilityState !== "hidden" &&
    network?.saveData !== true &&
    !["slow-2g", "2g"].includes(network?.effectiveType ?? "")
  );
}

function subscribeNetwork(listener: () => void) {
  const network = connection();
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  document.addEventListener("visibilitychange", listener);
  const supportsEvents =
    typeof network?.addEventListener === "function" &&
    typeof network?.removeEventListener === "function";
  if (supportsEvents) network.addEventListener?.("change", listener);
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
    document.removeEventListener("visibilitychange", listener);
    if (supportsEvents) network.removeEventListener?.("change", listener);
  };
}

export function NavigationPendingFeedback({ pending }: { pending: boolean }) {
  const t = useTranslations("common");
  if (!pending || typeof document === "undefined") return null;
  // Keep the progress outside the link's accessible name and transformed
  // ancestors (e.g. the pressed-link scale or sticky mobile navigation).
  return createPortal(
    <>
      <NavigationFeedbackBar />
      <span
        className="sr-only"
        role="status"
        data-testid="navigation-pending-status"
      >
        {t("states.loading")}
      </span>
    </>,
    document.body,
  );
}

/** Reflect Next's own interruptible navigation state; no optimistic URL change. */
export function LinkPendingFeedback() {
  const { pending } = useLinkStatus();
  return <NavigationPendingFeedback pending={pending} />;
}

type Props = Omit<ComponentProps<typeof Link>, "href" | "prefetch"> & {
  href: string;
  warmCore?: boolean;
};

export function RouteNavigationLink({
  href,
  warmCore = false,
  children,
  ...props
}: Props) {
  const canWarm = useSyncExternalStore(
    subscribeNetwork,
    getCanWarm,
    () => false,
  );
  const warm =
    warmCore &&
    canWarm &&
    props["aria-current"] !== "page" &&
    CORE_DESTINATIONS.has(href);
  return (
    <Link href={href} prefetch={warm ? null : false} {...props}>
      {children}
      <LinkPendingFeedback />
    </Link>
  );
}
