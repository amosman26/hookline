/**
 * GET /metrics is open by default, like most Prometheus targets: it carries
 * counts and timings, never payloads, keys or ids. Set METRICS_TOKEN to make
 * the scraper send `Authorization: Bearer <token>` (Prometheus calls this
 * `authorization.credentials` in a scrape config).
 */
export function metricsToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.METRICS_TOKEN;
  if (raw === undefined || raw === "") return null;
  if (raw.trim() !== raw || raw.length < 16) {
    throw new Error("METRICS_TOKEN must be at least 16 characters with no surrounding spaces");
  }
  return raw;
}
