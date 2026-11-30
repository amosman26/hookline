import { cookies } from "next/headers";
import { normaliseApiKey } from "./api-key";

export const SESSION_COOKIE = "hookline_key";
/** Eight hours: a working day, after which the key has to be pasted again. */
export const SESSION_MAX_AGE_SECONDS = 8 * 60 * 60;

/**
 * The cookie holds the API key itself. It is httpOnly, so page scripts can't
 * read it, and SameSite=Lax. Secure outside development; browsers still accept
 * Secure cookies on http://localhost.
 */
export function sessionCookieOptions(nodeEnv: string | undefined = process.env.NODE_ENV) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: nodeEnv !== "development" && nodeEnv !== "test",
    path: "/",
    maxAge: SESSION_MAX_AGE_SECONDS,
  };
}

/** The signed-in key, or null. Only checks the shape; the API checks the rest. */
export async function readSessionKey(): Promise<string | null> {
  const store = await cookies();
  return normaliseApiKey(store.get(SESSION_COOKIE)?.value);
}
