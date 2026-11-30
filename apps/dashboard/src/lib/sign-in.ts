import { normaliseApiKey } from "./api-key";
import type { Project, ProjectResult } from "./hookline-api";

export type SignInResult =
  { ok: true; key: string; project: Project } | { ok: false; error: string };

export const SIGN_IN_ERRORS = {
  malformed: "That doesn't look like a Hookline API key. Keys start with hl_live_.",
  unauthorized: "That key wasn't accepted. It may be mistyped or revoked.",
  unavailable: "Couldn't reach the Hookline API. Check it's running and try again.",
} as const;

/** Checks a pasted key against the API. The caller sets the cookie on success. */
export async function checkSignIn(
  input: unknown,
  lookUp: (key: string) => Promise<ProjectResult>,
): Promise<SignInResult> {
  const key = normaliseApiKey(input);
  if (!key) return { ok: false, error: SIGN_IN_ERRORS.malformed };

  const result = await lookUp(key);
  switch (result.status) {
    case "ok":
      return { ok: true, key, project: result.project };
    case "unauthorized":
      return { ok: false, error: SIGN_IN_ERRORS.unauthorized };
    case "unavailable":
      return { ok: false, error: SIGN_IN_ERRORS.unavailable };
  }
}
