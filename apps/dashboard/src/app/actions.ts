"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { apiBaseUrl } from "@/lib/config";
import { fetchProject } from "@/lib/hookline-api";
import { SESSION_COOKIE, sessionCookieOptions } from "@/lib/session";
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

export async function signOut(): Promise<void> {
  const store = await cookies();
  store.delete(SESSION_COOKIE);
  redirect("/sign-in");
}
