import type { Metadata } from "next";
import { SignInForm } from "./sign-in-form";

export const metadata: Metadata = { title: "Sign in" };

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { expired } = await searchParams;
  return (
    <section className="mx-auto max-w-md rounded-lg border border-slate-200 bg-white p-8">
      <h1 className="text-xl font-semibold tracking-tight">Sign in with an API key</h1>
      <p className="mt-2 text-sm text-slate-600">
        Paste a project API key. The dashboard keeps it in an httpOnly cookie for eight hours and
        sends it to the Hookline API on your behalf.
      </p>
      {expired !== undefined && (
        <p role="status" className="mt-4 rounded-md bg-amber-50 p-3 text-sm text-amber-900">
          Your key is no longer accepted. Sign in with another one.
        </p>
      )}
      <SignInForm />
    </section>
  );
}
