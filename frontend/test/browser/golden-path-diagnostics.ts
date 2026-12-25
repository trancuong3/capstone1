/** Synthetic Golden Path diagnostics: bounded allowlisted labels only, no payloads or IDs. */
export type GoldenEndpoint =
  | "retry-event"
  | "reading-event"
  | "compare"
  | "page-complete"
  | "navigate"
  | "finish"
  | "completion-summary"
  | "quiz-generate"
  | "quiz-next"
  | "quiz-answer";

export interface GoldenRequestLabel {
  endpoint: GoldenEndpoint;
  method: "GET" | "POST" | "PUT";
  retryStatus?: "CONFIRMED" | "FAILED" | "UNCERTAIN";
}

export function labelGoldenRequest(
  url: string,
  method: string,
  body?: unknown,
): GoldenRequestLabel | null {
  if (method !== "GET" && method !== "POST" && method !== "PUT") return null;
  let path: string;
  try {
    const parsed = new URL(url);
    if (parsed.origin !== "http://127.0.0.1:8000") return null;
    path = parsed.pathname;
  } catch {
    return null;
  }
  if (path === "/reading/events" && method === "POST") {
    const event =
      body && typeof body === "object"
        ? (body as Record<string, unknown>)
        : null;
    if (event?.Type !== "WORD_RETRY")
      return { endpoint: "reading-event", method };
    const status = event.Status;
    return {
      endpoint: "retry-event",
      method,
      ...(status === "CONFIRMED" ||
      status === "FAILED" ||
      status === "UNCERTAIN"
        ? { retryStatus: status }
        : {}),
    };
  }
  const suffix =
    /^\/reading\/sessions\/[^/]+\/(compare|navigate|finish|completion-summary)$/.exec(
      path,
    )?.[1];
  if (
    suffix === "compare" ||
    suffix === "navigate" ||
    suffix === "finish" ||
    suffix === "completion-summary"
  )
    return { endpoint: suffix, method };
  if (/^\/reading\/sessions\/[^/]+\/pages\/[^/]+\/complete$/.test(path))
    return { endpoint: "page-complete", method };
  if (path.startsWith("/tutor/")) {
    if (path.endsWith("/questions/generate"))
      return { endpoint: "quiz-generate", method };
    if (path.endsWith("/questions/next"))
      return { endpoint: "quiz-next", method };
    if (/\/questions\/[^/]+\/answer$/.test(path))
      return { endpoint: "quiz-answer", method };
  }
  return null;
}

export interface GoldenNetworkEntry extends GoldenRequestLabel {
  phase: "request" | "response" | "failed";
  elapsedMs: number;
  status?: number;
}

export function createGoldenNetworkTrace(now = () => performance.now()) {
  const start = now();
  const entries: GoldenNetworkEntry[] = [];
  return {
    record(
      label: GoldenRequestLabel,
      phase: GoldenNetworkEntry["phase"],
      status?: number,
    ) {
      entries.push({
        ...label,
        phase,
        elapsedMs: Math.max(0, Math.round(now() - start)),
        ...(status !== undefined &&
        Number.isInteger(status) &&
        status >= 100 &&
        status <= 599
          ? { status }
          : {}),
      });
      if (entries.length > 96) entries.shift();
    },
    snapshot: () => entries.map((entry) => ({ ...entry })),
  };
}
