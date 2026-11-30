import { redirect } from "next/navigation";
import { keyPrefix } from "@/lib/api-key";
import { apiBaseUrl } from "@/lib/config";
import { fetchProject } from "@/lib/hookline-api";
import { readSessionKey } from "@/lib/session";
import { signOut } from "./actions";

export default async function OverviewPage() {
  const key = await readSessionKey();
  if (!key) redirect("/sign-in");

  const result = await fetchProject(key, { baseUrl: apiBaseUrl() });
  // A key revoked since sign-in stops working here, on the next page load.
  if (result.status === "unauthorized") redirect("/sign-in?expired=1");

  if (result.status === "unavailable") {
    return (
      <section className="rounded-lg border border-amber-300 bg-amber-50 p-6">
        <h1 className="text-lg font-semibold">The Hookline API isn&apos;t responding</h1>
        <p className="mt-2 text-sm text-slate-700">
          The dashboard couldn&apos;t load your project ({result.reason}). Check the API is running
          and refresh the page.
        </p>
      </section>
    );
  }

  const { project } = result;
  return (
    <section className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <p className="text-sm text-slate-500">Project</p>
          <h1 className="text-2xl font-semibold tracking-tight">{project.name}</h1>
        </div>
        <form action={signOut}>
          <button
            type="submit"
            className="rounded-md border border-slate-300 bg-white px-3 py-1.5 text-sm font-medium hover:bg-slate-100"
          >
            Sign out
          </button>
        </form>
      </div>
      <dl className="grid gap-4 rounded-lg border border-slate-200 bg-white p-6 sm:grid-cols-3">
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">Project ID</dt>
          <dd className="mt-1 font-mono text-sm break-all">{project.id}</dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">Created</dt>
          <dd className="mt-1 text-sm">
            <time dateTime={project.createdAt}>{new Date(project.createdAt).toUTCString()}</time>
          </dd>
        </div>
        <div>
          <dt className="text-xs uppercase tracking-wide text-slate-500">Signed in with</dt>
          <dd className="mt-1 font-mono text-sm">{keyPrefix(key)}…</dd>
        </div>
      </dl>
    </section>
  );
}
