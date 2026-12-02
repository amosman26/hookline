export type RateTone = "none" | "good" | "warning" | "bad";

/**
 * A success rate as a percentage with one decimal, rounded down so that
 * 9,999 of 10,000 reads "99.9%" and never "100.0%": a full score should mean
 * nothing failed. An em dash when nothing in the window has finished.
 */
export function formatSuccessRate(rate: number | null): string {
  if (rate === null) return "—";
  const tenths = Math.floor(rate * 1000 + 1e-9);
  return `${(tenths / 10).toFixed(1)}%`;
}

/** Colour band for a rate: at least 99% good, at least 90% warning, else bad. */
export function rateTone(rate: number | null): RateTone {
  if (rate === null) return "none";
  if (rate >= 0.99) return "good";
  if (rate >= 0.9) return "warning";
  return "bad";
}

/** "24 hours", "7 days", "6 hours", "hour": the stats window in words. */
export function describeWindow(hours: number): string {
  if (hours === 1) return "hour";
  if (hours % 24 === 0 && hours > 24) return `${hours / 24} days`;
  return `${hours} hours`;
}

/**
 * A duration in the largest units that keep it readable: "41 ms", "1.2 s",
 * "2 min 3 s", "1 h 4 min". Used for request times and the gaps between
 * attempts, which run from milliseconds to the six-hour backoff cap.
 */
export function formatDuration(ms: number): string {
  if (ms < 1_000) return `${Math.max(0, Math.round(ms))} ms`;
  if (ms < 60_000) return `${(Math.floor(ms / 100) / 10).toFixed(1)} s`;
  const totalSeconds = Math.floor(ms / 1_000);
  if (totalSeconds < 3_600) {
    const seconds = totalSeconds % 60;
    return `${Math.floor(totalSeconds / 60)} min${seconds ? ` ${seconds} s` : ""}`;
  }
  const minutes = Math.floor(totalSeconds / 60) % 60;
  return `${Math.floor(totalSeconds / 3_600)} h${minutes ? ` ${minutes} min` : ""}`;
}

const timestampFormat = new Intl.DateTimeFormat("en-GB", {
  day: "numeric",
  month: "short",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hour12: false,
  timeZone: "UTC",
});

/** "2 Dec 2026, 18:00:05 UTC". Always UTC, so server and reader agree. */
export function formatTimestamp(iso: string): string {
  return `${timestampFormat.format(new Date(iso))} UTC`;
}

/**
 * A request or response body for display: JSON objects and arrays indented
 * with two spaces, anything else (plain text, HTML, truncated JSON) as it is.
 */
export function prettyBody(body: string): string {
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed === "object" && parsed !== null) return JSON.stringify(parsed, null, 2);
  } catch {
    // Not JSON: show it as sent.
  }
  return body;
}

export type AttemptTone = "good" | "warning" | "bad";

/**
 * How one attempt went, for the timeline: the status code, or "No response"
 * when the request never got one (timeout, refused connection). 2xx is good,
 * 408, 429 and 5xx are worth retrying (warning), anything else is bad.
 */
export function describeAttempt(statusCode: number | null): { label: string; tone: AttemptTone } {
  if (statusCode === null) return { label: "No response", tone: "warning" };
  if (statusCode >= 200 && statusCode < 300) return { label: `HTTP ${statusCode}`, tone: "good" };
  const retryable = statusCode === 408 || statusCode === 429 || statusCode >= 500;
  return { label: `HTTP ${statusCode}`, tone: retryable ? "warning" : "bad" };
}
