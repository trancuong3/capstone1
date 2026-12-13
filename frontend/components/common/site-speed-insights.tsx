"use client";

import type { BeforeSendMiddleware } from "@vercel/speed-insights";
import { SpeedInsights } from "@vercel/speed-insights/next";

import { VIREAD_CANONICAL_VERCEL_ORIGIN } from "@/lib/auth/hosting-origins.mjs";

// Exclude callbacks and unknown routes. Group measurements by section so
// child, book and session identifiers and query strings stay out of labels.
const sections = new Set([
  "dashboard",
  "reading",
  "reading-preparation",
  "reading-management",
  "books",
  "my-books",
  "entertainment",
  "reports",
  "karaoke",
]);

type Metric = { url: string; route?: string };

export function sectionMetric<T extends Metric>(event: T) {
  try {
    const url = new URL(event.url);
    const section = url.pathname.split("/")[1];
    if (section === "login" || section === "register") {
      // Only measure plain landing pages, never callbacks or redirect targets.
      if (url.search || url.hash || url.pathname !== "/" + section) return null;
    } else if (!sections.has(section)) {
      return null;
    }
    const route = "/" + section;
    return { ...event, route, url: url.origin + route };
  } catch {
    return null;
  }
}

export const filterSpeedInsight: BeforeSendMiddleware = (event) => {
  const metric = sectionMetric(event);
  if (
    !metric ||
    event.url !== VIREAD_CANONICAL_VERCEL_ORIGIN + metric.route ||
    (event.route !== undefined && event.route !== metric.route)
  ) {
    return null;
  }
  return { type: event.type, url: metric.url, route: metric.route };
};

export function SiteSpeedInsights() {
  return <SpeedInsights beforeSend={filterSpeedInsight} />;
}
