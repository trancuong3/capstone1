"use client";

import { SpeedInsights } from "@vercel/speed-insights/next";

// Exclude callbacks and unknown routes. Group measurements by section so
// child, book and session identifiers and query strings stay out of labels.
const sections = new Set([
  "admin",
  "dashboard",
  "reading",
  "books",
  "games",
  "entertainment",
  "practice",
  "reports",
  "progress",
  "history",
  "karaoke",
  "studio",
]);

type Metric = { url: string; route?: string };

export function sectionMetric<T extends Metric>(event: T) {
  try {
    const url = new URL(event.url);
    const section = url.pathname.split("/")[1];
    if (section === "login" || section === "register") {
      // Only measure plain landing pages, never callbacks or redirect targets.
      if (url.search || url.hash || url.pathname !== "/" + section) return null;
    } else if (section && !sections.has(section)) {
      return null;
    }
    const route = "/" + section;
    return { ...event, route, url: url.origin + route };
  } catch {
    return null;
  }
}

export function SiteSpeedInsights() {
  return <SpeedInsights beforeSend={sectionMetric} />;
}
