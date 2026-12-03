"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { apiBaseUrl } from "@/lib/config";
import { fetchProject, replayDelivery } from "@/lib/hookline-api";
import { replayedPath, replayOutcome, type ReplayState } from "@/lib/replay";
import { readSessionKey, SESSION_COOKIE, sessionCookieOptions } from "@/lib/session";
import { checkSignIn } from "@/lib/sign-in";

export interface SignInState {
  error: string | null;
}

export async function signIn(_previous: SignInState, formData: FormData): Promise<SignInState> {
  const baseUrl = apiBaseUrl();
  const result = await checkSignIn(formData.get("apiKey"), (key) => fetchProject(key, { baseUrl }));
  if (!result.ok) return { error: result.error };

  const store = await cookies();
  store.set(SESSION_COOKIE, result.key, sessionCookieOptions());
  redirect("/");
}

/**
 * Replays the delivery named in the form. Server actions can be posted to
 * directly, so the key comes from the session cookie and the API decides
 * whether the delivery belongs to that key's project.
 */
export async function replay(_previous: ReplayState, formData: FormData): Promise<ReplayState> {
  const key = await readSessionKey();
  if (!key) redirect("/sign-in");

  const deliveryId = formData.get("deliveryId");
  const result = await replayDelivery(key, typeof deliveryId === "string" ? deliveryId : "", {
    baseUrl: apiBaseUrl(),
  });
  const outcome = replayOutcome(result);
  if (outcome.outcome === "signed_out") redirect("/sign-in?expired=1");
  // Reload the delivery with a confirmation banner, so the page shows its new
  // status (pending, or already the result of the first new attempt).
  if (outcome.outcome === "queued") redirect(replayedPath(outcome.deliveryId));
  return outcome;
}

export async function signOut(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
  redirect("/sign-in");
}
