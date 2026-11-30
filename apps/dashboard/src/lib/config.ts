const DEFAULT_API_URL = "http://localhost:3000";

/**
 * Base URL of the Hookline API, from HOOKLINE_API_URL (default
 * http://localhost:3000, where `pnpm start` runs it). Throws on anything that
 * isn't an http(s) URL so a typo fails loudly instead of on every request.
 */
export function apiBaseUrl(env: Record<string, string | undefined> = process.env): string {
  const raw = env.HOOKLINE_API_URL?.trim() || DEFAULT_API_URL;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`HOOKLINE_API_URL is not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`HOOKLINE_API_URL must use http or https: ${raw}`);
  }
  return url.toString().replace(/\/+$/, "");
}
