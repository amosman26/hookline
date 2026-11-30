/** Same shape the API issues: `hl_live_` and 32 random bytes in base64url. */
const API_KEY_PATTERN = /^hl_live_[A-Za-z0-9_-]{43}$/;

/**
 * Trims a pasted key and returns it if it is well formed, otherwise null.
 * Lets the dashboard turn away typos without a round trip to the API; the API
 * still decides whether the key is real.
 */
export function normaliseApiKey(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const key = input.trim();
  return API_KEY_PATTERN.test(key) ? key : null;
}

/** The part of a key that is safe to show, e.g. `hl_live_x7Qa`. */
export function keyPrefix(key: string): string {
  return key.slice(0, "hl_live_".length + 4);
}
