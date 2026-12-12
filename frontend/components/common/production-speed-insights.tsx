"use client";

import type { BeforeSendMiddleware } from "@vercel/speed-insights";
import { SpeedInsights } from "@vercel/speed-insights/next";

import { VIREAD_CANONICAL_VERCEL_ORIGIN } from "@/lib/auth/hosting-origins.mjs";

// Only measure fixed routes. Never send OAuth parameters, child, book or session IDs.
const measuredScreens = new Set([
  "/login",
  "/register",
  "/dashboard",
  "/books",
  "/my-books",
  "/reading-preparation",
  "/reading-management",
  "/reports",
  "/karaoke",
  "/entertainment",
]);

export const filterSpeedInsight: BeforeSendMiddleware = (event) => {
  let url: URL;
  try {
    url = new URL(event.url);
  } catch {
    return null;
  }
  if (
    url.origin !== VIREAD_CANONICAL_VERCEL_ORIGIN ||
    url.search ||
    url.hash ||
    // The collector may retain the original route across a soft navigation.
    (event.route !== undefined && event.route !== url.pathname) ||
    !measuredScreens.has(url.pathname)
  ) {
    return null;
  }

  return {
    type: event.type,
    url: url.origin + url.pathname,
    route: url.pathname,
  };
};

export function ProductionSpeedInsights() {
  return <SpeedInsights beforeSend={filterSpeedInsight} />;
}
