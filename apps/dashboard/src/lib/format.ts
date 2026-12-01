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
